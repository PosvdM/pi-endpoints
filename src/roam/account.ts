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
import { Secrets, valueUnavailable, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { type Catalog, fetchCatalog } from "../catalog.ts";
import type { LatestResult } from "../family.ts";
import { imageModel } from "../images.ts";
import { latestFor, mayHaveLatest } from "../latest.ts";
import { RETRY_AFTER_MS } from "../modelsdev.ts";
import { type ResolvedModel, usesFallback } from "../resolve.ts";
import { CatalogRow, ImageModelChange, PROVIDER_TYPE, type RefreshProblem, Replacement, ServiceAddress, ServiceId, ServiceKind, ServiceSettings } from "./contract.ts";
import { messages } from "./messages.ts";
import { ModelData, type ModelsDevState } from "./model-data.ts";
import { endpointsPlugin } from "./plugin.ts";
import { refreshProblem, withoutKey } from "./refresh-problem.ts";
import { guardedFetch, isSendable } from "./request-guard.ts";
import { definitionOf, infoOf, offered, resolveModels, rowOf, serviceConfig, uniqueModels } from "./service-models.ts";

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
/** models.dev 下载失败后多久再试，不能短于 `updateModelsDev()` 自己的退避时间。 */
const MODELS_DEV_RETRY_MS = RETRY_AFTER_MS + 1000;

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

/** 图像模型由用户单独维护，不随服务目录刷新。没有设置的服务按空列表处理。 */
export const ImageModelsValue = endpointsPlugin.thingValue(ServiceKind, "image-models", {
	version: 1,
	schema: arr(str()),
	empty: [],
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
	version: 2,
	params: { service: ServiceId },
	members: {
		/** 有密钥，并且没有发现它读不出来。 */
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
		setImageModel: method(ImageModelChange),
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

type Refusal = "noAttempt" | "keyEmpty" | "keyInvalid" | "changedMeanwhile" | "addressInvalid" | "imageIdInvalid" | "chatIdInUse";

/** 没有密钥，或者密钥库里的密钥丢失、损坏，需要用户重新填写。 */
class KeyNeeded extends PluginError {
	readonly reason: "needsKey" | "keyUnreadable";

	constructor(reason: KeyNeeded["reason"]) {
		super(endpointsPlugin.id("needs-key"), `pi-endpoints: ${reason}`, { message: messages.message(reason) });
		this.reason = reason;
	}
}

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
			const images = ImageModelsValue.at(self, service);
			// 同一个服务只按 ID 查模型定义。图像模型不出现在对话设置里，也不能让“每系最新”把它换上来。
			const chatCatalog = self.derive([saved.value, images.value], ([catalog, ids]) => {
				if (catalog === null || ids.length === 0) return catalog;
				const reserved = new Set(ids);
				return { ...catalog, models: catalog.models.filter(({ id }) => !reserved.has(id)) };
			});
			const data = self.get(ModelData, {});
			const secrets = self.get(Secrets, {});
			const problem = self.writable<RefreshProblem | null>(null);
			/** 发现读不出来的密钥的编号。换了密钥后编号不同，自然失效。不保存，对象每次启动时重新检查。 */
			const lostToken = self.writable("");

			/** 当前地址的目录。更换地址后，旧地址的目录不再使用。 */
			const catalogOf = (settings: StoredSettings, catalog: Static<typeof StoredCatalog> | null): Catalog | undefined =>
				catalog !== null && catalog.baseUrl === settings.address ? catalog : undefined;
			const currentCatalog = () => catalogOf(stored.value.value, chatCatalog.value);

			// 几个成员和定时检查都从同一份结果算出，输入不变时只算一次。`changedAt` 变化说明 models.dev 数据变了。
			const resolved = latestOnly((settings: StoredSettings, catalog: Static<typeof StoredCatalog> | null, _changedAt: number) =>
				resolveModels(settings, catalogOf(settings, catalog)),
			);
			const sources = [stored.value, chatCatalog, data.changedAt] as const;

			/** 可以做的“每系最新”替换，不看开关。没有 models.dev 数据时分不出哪些模型能对话，不换。 */
			const planOf = latestOnly(
				(settings: StoredSettings, catalog: Static<typeof StoredCatalog> | null, _changedAt: number, modelsDev: ModelsDevState): LatestResult | undefined => {
					const current = catalogOf(settings, catalog);
					return current === undefined || modelsDev !== "ready" ? undefined : latestFor(serviceConfig(settings), current);
				},
			);

			// 定时检查有三件事，各自的到期时间都由当前状态算出：刷新目录、下载 models.dev、更换模型。
			// 状态变化后调用 `plan()` 重新安排，不需要由触发变化的地方决定接下来做哪件事。
			const schedule = new CheckSchedule();
			/** 最近一次请求或启用模型的时间，更换模型从这时起等 `QUIET_MS`。 */
			let lastUseAt = Date.now();
			let failedAt = 0;
			/** 地址或密钥变化后立即刷新，不等到期。 */
			let refreshNow = false;
			/** 下一次检查 models.dev 的时间，下载期间为无穷大。只在用得到它时有效。 */
			let modelsDevDueAt = 0;
			/** 更换模型时保存失败，这个时间之前不再试。 */
			let switchRetryAt = 0;
			// 地址或密钥变化、对象结束时，中止正在进行的刷新。
			let runs = new AbortController();
			let ended = false;

			const refreshDueAt = (): number => {
				const { token } = stored.value.value;
				// 没有可用的密钥时暂停，重新填写后编号变化，立即刷新。
				if (token === "" || token === lostToken.value) return Number.POSITIVE_INFINITY;
				if (refreshNow) return 0;
				// 手动刷新失败时目录可能还没到期，也要重试，否则失败提示会一直留到目录到期。
				if (failedAt !== 0) return failedAt + RETRY_MS;
				const catalog = currentCatalog();
				return catalog === undefined ? 0 : catalog.fetchedAt + REFRESH_MS;
			};
			/** 用得到 models.dev 的情况和 pi 扩展的 `needsModelsDev()` 相同：开关打开、可能有新版，或者有模型的参数要靠它补。 */
			const modelsDevDue = (): number => {
				const settings = stored.value.value;
				const catalog = currentCatalog();
				if (catalog === undefined) return Number.POSITIVE_INFINITY;
				const needed =
					settings.latestPerFamily ||
					mayHaveLatest(serviceConfig(settings), catalog) ||
					resolved(settings, chatCatalog.value, data.changedAt.value).some(usesFallback);
				return needed ? modelsDevDueAt : Number.POSITIVE_INFINITY;
			};
			const switchDueAt = (): number => {
				const settings = stored.value.value;
				if (!settings.latestPerFamily) return Number.POSITIVE_INFINITY;
				if (planOf(settings, chatCatalog.value, data.changedAt.value, data.modelsDev.value) === undefined) return Number.POSITIVE_INFINITY;
				return Math.max(lastUseAt + QUIET_MS, switchRetryAt);
			};
			const plan = () => schedule.dueAt(Math.min(refreshDueAt(), modelsDevDue(), switchDueAt()));

			/** 密钥丢失或损坏：状态变成需要重新填写。临时性的故障不算。 */
			const loseKey = (token: string) => {
				lostToken.set(token);
				problem.set({ message: messages.message("keyUnreadable"), details: "", at: epochNow() });
				plan();
			};
			/** 之前读不出来的密钥又能读了，如补上了密钥库的密钥。 */
			const recoverKey = () => {
				lostToken.set("");
				failedAt = 0;
				problem.set(null);
				plan();
			};

			const readKey = async (context: Context): Promise<{ address: string; token: string; key: string }> => {
				for (let attempt = 0; ; attempt++) {
					const { address, token } = stored.value.value;
					if (token === "") throw new KeyNeeded("needsKey");
					try {
						const key = await withSecret(secrets, { thing: service, token }, storedKey, context);
						if (lostToken.value === token) recoverKey();
						return { address, token, key };
					} catch (error) {
						// 读的同时换了密钥，旧密钥已经删除：用新的再读一次。
						const replaced = stored.value.value.token !== token;
						if (replaced && attempt === 0) continue;
						if (replaced || !(valueUnavailable(error) || error instanceof SyntaxError)) throw error;
						loseKey(token);
						throw new KeyNeeded("keyUnreadable");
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
					const catalog = await fetchCatalog(now.address, key, {
						signal: AbortSignal.any(stops),
						fetch: guardedFetch(now.address),
						cleanBody: (body) => withoutKey(body, key),
					});
					if (run.aborted) return "superseded";
					try {
						await saved.update(() => ({ ...catalog, models: uniqueModels(catalog.models), baseUrl: now.address }), context);
					} catch (error) {
						reportError("pi-endpoints: a model list was not saved", error, context);
						throw new SaveFailed();
					}
					failedAt = 0;
					problem.set(null);
					return undefined;
				} catch (error) {
					if (run.aborted || context.abortSignal?.aborted === true) return "superseded";
					failure = error instanceof SaveFailed
						? { message: messages.message("refreshInternal"), details: "" }
						: error instanceof KeyNeeded
							? { message: messages.message(error.reason), details: "" }
							: error instanceof PluginError
								? { message: messages.message("vaultFailed"), details: "" }
								: refreshProblem(error, key, timeout.aborted ? REFRESH_TIMEOUT_MS / 1000 : undefined);
				}
				failedAt = Date.now();
				const shown: RefreshProblem = { ...failure, at: epochNow() };
				problem.set(shown);
				return shown;
			};

			// 手动刷新和定时刷新排队，一次一个。
			const refreshQueue = inOrder();
			const refresh = (context: Ctx<PiRoamPrincipal>) => refreshQueue(() => refreshOnce(context)).finally(plan);

			// 启用对话模型、添加图像模型和自动换版分属两份存储。按顺序检查并写入，避免同时占用同一个 ID。
			const changeModels = inOrder();

			/** 执行“每系最新”。在事务里按当时的设置重新计算，`force` 为真时不看开关。 */
			const switchModels = (force: boolean, ctx: Ctx<PiRoamPrincipal>) => changeModels(async () => {
				await stored.update((current) => {
					if (!force && !current.latestPerFamily) return current;
					const result = planOf(current, chatCatalog.value, data.changedAt.value, data.modelsDev.value);
					if (result === undefined) return current;
					return { ...current, enabled: result.enabled, switched: { at: epochNow(), replacements: result.replacements } };
				}, ctx);
			});

			/** 在后台更新 models.dev。连不上时要等 60 秒，不能让刷新目录等它。 */
			const startModelsDev = (ctx: Ctx<PiRoamPrincipal>): void => {
				modelsDevDueAt = Number.POSITIVE_INFINITY;
				void data
					.update({}, ctx)
					.then(
						(state) => {
							modelsDevDueAt = Date.now() + (state === "ready" ? REFRESH_MS : MODELS_DEV_RETRY_MS);
						},
						(error: unknown) => {
							const stopped = ctx.abortSignal?.aborted === true;
							modelsDevDueAt = stopped ? 0 : Date.now() + MODELS_DEV_RETRY_MS;
							if (!stopped) reportError("pi-endpoints: models.dev was not updated", error, ctx);
						},
					)
					.then(plan);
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
			self.on(chatCatalog, async () => plan());
			self.on(data.changedAt, async () => plan());
			self.on(data.modelsDev, async () => plan());
			self.onLive(async (ctx) => {
				route ??= routeOf(stored.value.value);
				// 目录没到期时不会用到密钥，先读一次，密钥丢失时状态才正确。读不出来的结果由 `readKey()` 记下。
				await readKey(ctx).catch(() => {});
				plan();
				await schedule.run(async () => {
					try {
						if (refreshDueAt() <= Date.now()) await refresh(ctx);
						if (modelsDevDue() <= Date.now()) startModelsDev(ctx);
						if (switchDueAt() <= Date.now()) await switchModels(false, ctx);
					} catch (error) {
						if (ctx.abortSignal?.aborted === true) return;
						reportError("pi-endpoints: a scheduled check failed", error, ctx);
						switchRetryAt = Date.now() + RETRY_MS;
					}
					plan();
				}, ctx);
			});

			return {
				signedIn: self.derive([stored.value, lostToken], ([{ token }, lost]) => token !== "" && token !== lost),
				models: modelRows(
					self,
					self.derive(sources, ([settings, catalog, changedAt]): ModelInfo[] => offered(resolved(settings, catalog, changedAt), settings.enabled).map(infoOf)),
				),
				// 没有目录时仍能列出手动添加的图像模型和已启用的对话模型。
				listed: self.derive([...sources, problem, images.value], ([settings, catalog, , failure, ids]): ModelCatalog =>
					failure !== null && ids.length === 0 && settings.enabled.length === 0 && catalogOf(settings, catalog) === undefined
						? { kind: "failed", message: failure.message, details: "" }
						: LISTED,
				),
				// models.dev 变化也会改变模型定义。会话进程看到这个时间变化时会重新读取定义。
				refreshedAt: self.derive(sources, ([settings, catalog, changedAt]): ModelsRefreshedAt => {
					const current = catalogOf(settings, catalog);
					return current === undefined ? NO_REFRESH : { kind: "refreshed", at: epochOf(Math.max(current.fetchedAt, changedAt)) };
				}),
				settings: self.derive([...sources, data.modelsDev, problem, images.value], ([settings, catalog, changedAt, modelsDev, failure, imageModels]): ServiceSettings => ({
					imageModels,
					address: settings.address,
					latestPerFamily: settings.latestPerFamily,
					pending: planOf(settings, catalog, changedAt, modelsDev)?.replacements ?? [],
					switched: settings.switched,
					modelsDevFailed: modelsDev === "failed",
					problem: failure,
				})),
				catalog: self.derive(sources, ([settings, catalog, changedAt]) => {
					const enabled = new Set(settings.enabled);
					return resolved(settings, catalog, changedAt).map((model) => rowOf(model, enabled));
				}),
				definition: async ({ model }) => {
					const settings = stored.value.value;
					if (images.value.value.includes(model)) return { ...imageModel(model), provider: PROVIDER_TYPE, baseUrl: settings.address };
					const found = offered(resolved(settings, chatCatalog.value, data.changedAt.value), settings.enabled).find(({ id }) => id === model);
					return found === undefined ? null : definitionOf(found, settings.address);
				},
				authorize: async (_args, ctx) => {
					lastUseAt = Date.now();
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
				setEnabled: ({ model, enabled }, ctx) => changeModels(async () => {
					if (enabled) {
						const settings = stored.value.value;
						const found = resolved(settings, chatCatalog.value, data.changedAt.value).find(({ id }) => id === model);
						if (found === undefined) throw invalid("args", "pi-endpoints: no such model", { message: messages.message("notListed", model) });
						if (rowOf(found, new Set()).notChat !== undefined) throw invalid("args", "pi-endpoints: not a chat model", { message: messages.message("cannotChat", model) });
					}
					// 刚启用的旧版也留出等待时间，不会立即被换掉。
					if (enabled && !stored.value.value.enabled.includes(model)) lastUseAt = Date.now();
					await stored.update((current) => {
						const rest = current.enabled.filter((id) => id !== model);
						return { ...current, enabled: enabled ? [...rest, model] : rest };
					}, ctx);
					plan();
					return null;
				}),
				setImageModel: ({ model, enabled }, ctx) => changeModels(async () => {
					const id = model.trim();
					if (!id || /[\x00-\x1f\x7f]/.test(id)) throw refused("imageIdInvalid");
					if (enabled && stored.value.value.enabled.includes(id)) throw refused("chatIdInUse");
					return images.update((ids) => {
						if (!enabled) return ids.filter((current) => current !== id);
						return ids.includes(id) ? ids : [...ids, id];
					}, ctx);
				}),
				setLatestPerFamily: async ({ on }, ctx) => {
					await stored.update((current) => ({ ...current, latestPerFamily: on }), ctx);
					// 用户刚打开开关，不等空闲。还没有 models.dev 数据时，由定时检查下载，之后照常等待。
					if (on) await switchModels(false, ctx);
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

/** 取出 Secrets 里存的密钥，内容不对时抛 `SyntaxError`。 */
function storedKey(bytes: Uint8Array): string {
	const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
	const key = typeof value === "object" && value !== null ? (value as { key?: unknown }).key : undefined;
	if (typeof key !== "string") throw new SyntaxError("pi-endpoints: the stored API key is damaged");
	return key;
}

/** 依次执行。失败只交给发起这次操作的人，不影响下一次。 */
function inOrder() {
	let line: Promise<unknown> = Promise.resolve();
	return <T>(run: () => Promise<T>) => {
		const next = line.then(run);
		line = next.catch(() => {});
		return next;
	};
}

/** 记住最近一次的结果，参数不变时直接返回。 */
function latestOnly<A extends readonly unknown[], T>(compute: (...args: A) => T): (...args: A) => T {
	let last: { readonly args: A; readonly value: T } | undefined;
	return (...args) => {
		const known = last;
		if (known !== undefined && args.every((value, at) => value === known.args[at])) return known.value;
		const value = compute(...args);
		last = { args, value };
		return value;
	};
}
