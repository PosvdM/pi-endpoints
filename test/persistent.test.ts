import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Endpoints } from "../src/endpoints.ts";
import { setModelsDevForTest } from "../src/modelsdev.ts";
import {
	applyPersistentPayload,
	buildPersistentDeveloperText,
	checkPersistentSupport,
	formatUtcTime,
	isAstraPersistentModelId,
	PERSISTENT_BUDGET_MS,
	PERSISTENT_LEVEL,
	PERSISTENT_REFRESH_INTERVAL_MS,
	PERSISTENT_STATUS_KEY,
	PersistentTurnTracker,
	pickPersistentFallbackEffort,
	pickRestoreThinkingLevel,
	registerPersistent,
	setSupportedThinkingLevelsForTest,
} from "../src/persistent.ts";
import { PI_LEVELS, supportedLevels } from "../src/resolve.ts";
import { fakePi, useTempAgentDir } from "./helpers.ts";

let temp: ReturnType<typeof useTempAgentDir>;

const BASE_LEVELS = ["low", "medium", "high", "xhigh", "max"];
const ASTRA_LEVELS = [...BASE_LEVELS, "ultra", "persistent"];

function writeFixture(
	dir: string,
	options: {
		services?: unknown[];
		auth?: Record<string, unknown>;
		cache?: Record<string, unknown>;
	} = {},
) {
	const services = options.services ?? [
		{
			name: "cpa",
			displayName: "Magpie",
			baseUrl: "https://cpa.test",
			enabled: ["codex/gpt-6.3-astra", "codex/gpt-6.2-sol"],
			overrides: {},
		},
		{
			name: "alt",
			displayName: "Alt",
			baseUrl: "https://alt.test",
			enabled: ["gpt-6.4-astra"],
			overrides: {},
		},
	];
	const auth = options.auth ?? {
		cpa: { apiKey: "k-cpa" },
		alt: { apiKey: "k-alt" },
	};
	const cache = options.cache ?? {
		cpa: {
			fetchedAt: 1,
			codex: true,
			baseUrl: "https://cpa.test",
			models: [
				{ id: "codex/gpt-6.3-astra", ownedBy: "codex", reasoningLevels: ASTRA_LEVELS },
				{ id: "codex/gpt-6.2-sol", ownedBy: "codex", reasoningLevels: BASE_LEVELS },
				{ id: "codex/gpt-6.2-astra", ownedBy: "codex", reasoningLevels: ASTRA_LEVELS },
			],
		},
		alt: {
			fetchedAt: 1,
			codex: true,
			baseUrl: "https://alt.test",
			models: [{ id: "gpt-6.4-astra", ownedBy: "openai", reasoningLevels: ASTRA_LEVELS }],
		},
	};
	writeFileSync(join(dir, "endpoints.json"), JSON.stringify({ services }));
	writeFileSync(join(dir, "endpoints-auth.json"), JSON.stringify(auth));
	writeFileSync(join(dir, "endpoints-cache.json"), JSON.stringify(cache));
}

interface Harness {
	endpoints: Endpoints;
	providers: Map<string, ProviderConfig>;
	runCommand: (args: string, ctx?: FakeCtx) => Promise<void>;
	getCompletions: (prefix: string) => { value: string; label: string; description?: string }[] | null | undefined;
	emit: (eventName: string, event: unknown, ctx?: FakeCtx) => unknown;
	getThinkingLevel: () => string;
	setHostThinkingLevel: (level: string) => void;
	setThinkingLevelCalls: string[];
	ctx: FakeCtx;
}

interface FakeCtx {
	hasUI: boolean;
	model: Model<Api> | undefined;
	ui: {
		notify: ReturnType<typeof vi.fn>;
		setStatus: ReturnType<typeof vi.fn>;
	};
}

function makeModel(provider: string, id: string, extra: Partial<Model<Api>> = {}): Model<Api> {
	return {
		provider,
		id,
		name: id,
		api: "openai-responses",
		baseUrl: `https://${provider}.test/v1`,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272000,
		maxTokens: 128000,
		...extra,
	} as Model<Api>;
}

function createHarness(
	options: {
		now?: () => number;
		initialLevel?: string;
		initialModel?: Model<Api>;
		nativeHost?: boolean;
	} = {},
): Harness {
	let thinkingLevel = options.initialLevel ?? "max";
	const setThinkingLevelCalls: string[] = [];
	const listeners = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void>; getArgumentCompletions?: (prefix: string) => any }>();
	const providers = new Map<string, ProviderConfig>();

	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			const list = listeners.get(name) ?? [];
			list.push(handler);
			listeners.set(name, list);
		},
		registerCommand: (name: string, def: any) => commands.set(name, def),
		registerProvider: (name: string, config: ProviderConfig) => providers.set(name, config),
		unregisterProvider: (name: string) => providers.delete(name),
		getThinkingLevel: () => thinkingLevel as ThinkingLevel,
		setThinkingLevel: (level: ThinkingLevel) => {
			const prev = thinkingLevel;
			const next = level as string;
			// 模仿宿主：未支持原生 persistent 时钳制回 max。
			const effective = next === PERSISTENT_LEVEL && !options.nativeHost ? "max" : next;
			setThinkingLevelCalls.push(next);
			thinkingLevel = effective;
			if (effective !== prev) {
				emit("thinking_level_select", { type: "thinking_level_select", level: effective, previousLevel: prev });
			}
		},
	} as unknown as ExtensionAPI;

	const endpoints = new Endpoints(pi);
	endpoints.registerAll();
	registerPersistent(pi, endpoints, { now: options.now });

	const registeredAstra = providers.get("cpa")?.models?.find((m) => m.id === "codex/gpt-6.3-astra");
	const defaultModel =
		options.initialModel ??
		makeModel("cpa", "codex/gpt-6.3-astra", {
			thinkingLevelMap: (registeredAstra as any)?.thinkingLevelMap,
		});

	const ctx: FakeCtx = {
		hasUI: true,
		model: defaultModel,
		ui: {
			notify: vi.fn(),
			setStatus: vi.fn(),
		},
	};

	const emit = (eventName: string, event: unknown, customCtx?: FakeCtx) => {
		let lastResult: unknown;
		for (const handler of listeners.get(eventName) ?? []) {
			const res = handler(event, customCtx ?? ctx);
			if (res !== undefined) lastResult = res;
		}
		return lastResult;
	};

	const setHostThinkingLevel = (next: string) => {
		const prev = thinkingLevel;
		thinkingLevel = next;
		if (next !== prev) {
			emit("thinking_level_select", { type: "thinking_level_select", level: next, previousLevel: prev });
		}
	};

	return {
		endpoints,
		providers,
		ctx,
		setThinkingLevelCalls,
		getThinkingLevel: () => thinkingLevel,
		setHostThinkingLevel,
		getCompletions: (prefix) => commands.get("persistent")?.getArgumentCompletions?.(prefix),
		runCommand: async (args, customCtx) => {
			await commands.get("persistent")?.handler(args, customCtx ?? ctx);
		},
		emit,
	};
}

/** 模拟 Keel 宿主对 thinkingLevelMap.persistent 的原生支持。 */
function enableNativeHostProbe() {
	setSupportedThinkingLevelsForTest((model) => {
		if (!model.reasoning) return ["off"];
		const map = (model.thinkingLevelMap ?? {}) as Record<string, string | null | undefined>;
		const levels: string[] = [];
		for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max", PERSISTENT_LEVEL]) {
			const mapped = map[level];
			if (mapped === null) continue;
			if ((level === "xhigh" || level === "max" || level === PERSISTENT_LEVEL) && mapped === undefined) continue;
			levels.push(level);
		}
		return levels;
	});
}

beforeEach(() => {
	temp = useTempAgentDir();
	setModelsDevForTest(undefined);
	setSupportedThinkingLevelsForTest(undefined);
	writeFixture(temp.dir);
});

afterEach(() => {
	setSupportedThinkingLevelsForTest(undefined);
	vi.unstubAllGlobals();
	temp.cleanup();
});

describe("模型支持条件与 Astra ID 匹配", () => {
	it("识别 GPT-6.3 及后续 Astra（兼容路径前缀和日期/变体后缀），排除旧版与其他系列", () => {
		expect(isAstraPersistentModelId("gpt-6.3-astra")).toBe(true);
		expect(isAstraPersistentModelId("openai/gpt-6.3-astra")).toBe(true);
		expect(isAstraPersistentModelId("codex/gpt-6.3-astra")).toBe(true);
		expect(isAstraPersistentModelId("a/b/gpt-6.3-astra-2026-12-15")).toBe(true);
		expect(isAstraPersistentModelId("gpt-6.3-astra-preview")).toBe(true);
		expect(isAstraPersistentModelId("gpt-6.4-astra")).toBe(true);
		expect(isAstraPersistentModelId("gpt-6.10-astra")).toBe(true);
		expect(isAstraPersistentModelId("gpt-7-astra")).toBe(true);
		expect(isAstraPersistentModelId("GPT-6.3-Astra")).toBe(true);

		expect(isAstraPersistentModelId("gpt-6.2-astra")).toBe(false);
		expect(isAstraPersistentModelId("gpt-6-astra")).toBe(false);
		expect(isAstraPersistentModelId("gpt-5.6-astra")).toBe(false);
		expect(isAstraPersistentModelId("gpt-6.3-sol")).toBe(false);
		expect(isAstraPersistentModelId("gpt-6.3-terra")).toBe(false);
		expect(isAstraPersistentModelId("gpt-6.3-astrax")).toBe(false);
		expect(isAstraPersistentModelId("gpt-6.3-astra-high")).toBe(false);
		expect(isAstraPersistentModelId("gpt-6.3-astra-max")).toBe(false);
		expect(isAstraPersistentModelId("claude-opus-5-5")).toBe(false);
	});

	it("逐项校验服务、启用状态、协议、目录 persistent 与手动禁用", () => {
		const { pi } = fakePi();
		const endpoints = new Endpoints(pi);

		expect(checkPersistentSupport(endpoints, undefined).supported).toBe(false);
		expect(checkPersistentSupport(endpoints, makeModel("openai", "gpt-6.3-astra")).supported).toBe(false);
		expect(checkPersistentSupport(endpoints, makeModel("cpa", "codex/gpt-6.3-astra"))).toEqual({
			supported: true,
			effort: "persistent",
			service: "cpa",
			modelId: "codex/gpt-6.3-astra",
		});
		// 未在 pi-endpoints 启用
		expect(checkPersistentSupport(endpoints, makeModel("cpa", "codex/gpt-6.2-astra")).supported).toBe(false);
		// 非 Astra
		expect(checkPersistentSupport(endpoints, makeModel("cpa", "codex/gpt-6.2-sol")).supported).toBe(false);
		// 非 openai-responses
		expect(checkPersistentSupport(endpoints, makeModel("cpa", "codex/gpt-6.3-astra", { api: "openai-completions" })).supported).toBe(false);

		// 手动把协议改成 openai-completions 后不可用
		endpoints.setOverride("cpa", "codex/gpt-6.3-astra", { api: "openai-completions" });
		expect(checkPersistentSupport(endpoints, makeModel("cpa", "codex/gpt-6.3-astra")).supported).toBe(false);

		// 手动关闭思考或禁用 persistent 档位后不可用
		endpoints.setOverride("cpa", "codex/gpt-6.3-astra", { thinkingLevels: [] });
		expect(checkPersistentSupport(endpoints, makeModel("cpa", "codex/gpt-6.3-astra")).supported).toBe(false);

		endpoints.setOverride("cpa", "codex/gpt-6.3-astra", { thinkingLevelMap: { low: "low", max: "max", persistent: null } as any });
		expect(checkPersistentSupport(endpoints, makeModel("cpa", "codex/gpt-6.3-astra")).supported).toBe(false);

		// 恢复覆盖后可用；停用服务后不可用
		endpoints.setOverride("cpa", "codex/gpt-6.3-astra", undefined);
		expect(checkPersistentSupport(endpoints, makeModel("cpa", "codex/gpt-6.3-astra")).supported).toBe(true);
		endpoints.setServiceDisabled("cpa", true);
		expect(checkPersistentSupport(endpoints, makeModel("cpa", "codex/gpt-6.3-astra")).supported).toBe(false);
	});

	it("目录未列出 persistent 时拒绝；保留目录里的原始 effort 大小写", () => {
		writeFixture(temp.dir, {
			cache: {
				cpa: {
					fetchedAt: 1,
					codex: true,
					baseUrl: "https://cpa.test",
					models: [{ id: "codex/gpt-6.3-astra", ownedBy: "codex", reasoningLevels: BASE_LEVELS }],
				},
				alt: {
					fetchedAt: 1,
					codex: true,
					baseUrl: "https://alt.test",
					models: [{ id: "gpt-6.4-astra", ownedBy: "openai", reasoningLevels: [...BASE_LEVELS, "Persistent"] }],
				},
			},
		});
		const endpoints = new Endpoints(fakePi().pi);
		expect(checkPersistentSupport(endpoints, makeModel("cpa", "codex/gpt-6.3-astra")).supported).toBe(false);
		expect(checkPersistentSupport(endpoints, makeModel("alt", "gpt-6.4-astra"))).toEqual({
			supported: true,
			effort: "Persistent",
			service: "alt",
			modelId: "gpt-6.4-astra",
		});
	});

	it("校验目录缓存来源 baseUrl 与模型实际调用地址，拒绝旧缓存和指向其他地址的覆盖", async () => {
		enableNativeHostProbe();
		writeFixture(temp.dir, {
			services: [
				{
					name: "changed",
					displayName: "Changed",
					baseUrl: "https://new-relay.test",
					enabled: ["codex/gpt-6.3-astra"],
					overrides: {},
				},
				{
					name: "legacy",
					displayName: "Legacy",
					baseUrl: "https://legacy.test",
					enabled: ["codex/gpt-6.3-astra"],
					overrides: {},
				},
				{
					name: "cpa",
					displayName: "Magpie",
					baseUrl: "https://cpa.test",
					enabled: ["codex/gpt-6.3-astra", "codex/gpt-6.4-astra"],
					overrides: {
						"codex/gpt-6.3-astra": { baseUrl: "https://other.test/v1" },
						"codex/gpt-6.4-astra": { baseUrl: "https://cpa.test/v1/" },
					},
				},
			],
			auth: { changed: { apiKey: "k1" }, legacy: { apiKey: "k2" }, cpa: { apiKey: "k3" } },
			cache: {
				changed: {
					fetchedAt: 1,
					codex: true,
					baseUrl: "https://old-relay.test",
					models: [{ id: "codex/gpt-6.3-astra", ownedBy: "codex", reasoningLevels: ASTRA_LEVELS }],
				},
				legacy: {
					fetchedAt: 1,
					codex: true,
					models: [{ id: "codex/gpt-6.3-astra", ownedBy: "codex", reasoningLevels: ASTRA_LEVELS }],
				},
				cpa: {
					fetchedAt: 1,
					codex: true,
					baseUrl: "https://cpa.test",
					models: [
						{ id: "codex/gpt-6.3-astra", ownedBy: "codex", reasoningLevels: ASTRA_LEVELS },
						{ id: "codex/gpt-6.4-astra", ownedBy: "codex", reasoningLevels: ASTRA_LEVELS },
					],
				},
			},
		});

		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.registerAll();

		// 目录缓存来源地址不一致或缺失时：注册期（含 refreshModels）不提供 persistent，运行期拒绝
		const changedModel = providers.get("changed")?.models?.find((m) => m.id === "codex/gpt-6.3-astra") as any;
		const legacyModel = providers.get("legacy")?.models?.find((m) => m.id === "codex/gpt-6.3-astra") as any;
		expect(changedModel.thinkingLevelMap?.persistent).toBeUndefined();
		expect(legacyModel.thinkingLevelMap?.persistent).toBeUndefined();
		expect(checkPersistentSupport(endpoints, makeModel("changed", "codex/gpt-6.3-astra", { baseUrl: "https://new-relay.test/v1" })).supported).toBe(false);
		expect(checkPersistentSupport(endpoints, makeModel("legacy", "codex/gpt-6.3-astra", { baseUrl: "https://legacy.test/v1" })).supported).toBe(false);

		const changedRefreshed =
			(await providers.get("changed")?.refreshModels?.({ allowNetwork: false, signal: new AbortController().signal } as never)) ?? [];
		expect((changedRefreshed.find((m: any) => m.id === "codex/gpt-6.3-astra") as any)?.thinkingLevelMap?.persistent).toBeUndefined();

		// override.baseUrl 指向其他服务端时拒绝；指向当前服务的标准 Responses 地址（含末尾斜杠）时允许
		const otherAddrModel = providers.get("cpa")?.models?.find((m) => m.id === "codex/gpt-6.3-astra") as any;
		const sameAddrModel = providers.get("cpa")?.models?.find((m) => m.id === "codex/gpt-6.4-astra") as any;
		expect(otherAddrModel.thinkingLevelMap?.persistent).toBeUndefined();
		expect(sameAddrModel.thinkingLevelMap?.persistent).toBe("high");
		expect(checkPersistentSupport(endpoints, makeModel("cpa", "codex/gpt-6.3-astra", { baseUrl: "https://other.test/v1" })).supported).toBe(false);
		expect(checkPersistentSupport(endpoints, makeModel("cpa", "codex/gpt-6.4-astra", { baseUrl: "https://cpa.test/v1/" })).supported).toBe(true);

		const cpaRefreshed =
			(await providers.get("cpa")?.refreshModels?.({ allowNetwork: false, signal: new AbortController().signal } as never)) ?? [];
		expect((cpaRefreshed.find((m: any) => m.id === "codex/gpt-6.3-astra") as any)?.thinkingLevelMap?.persistent).toBeUndefined();
		expect((cpaRefreshed.find((m: any) => m.id === "codex/gpt-6.4-astra") as any)?.thinkingLevelMap?.persistent).toBe("high");

		// 运行期模型快照携带过期的其他 baseUrl 时也拒绝
		expect(checkPersistentSupport(endpoints, makeModel("cpa", "codex/gpt-6.4-astra", { baseUrl: "https://stale.test/v1" })).supported).toBe(false);
	});
});

describe("模型注册与原生 persistent 档位探测", () => {
	it("宿主未支持原生 persistent 时不写入 thinkingLevelMap.persistent，不改 PI_LEVELS 或普通 max", () => {
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.registerAll();

		expect(PI_LEVELS).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
		const astra = providers.get("cpa")?.models?.find((m) => m.id === "codex/gpt-6.3-astra") as any;
		expect(astra.thinkingLevelMap).toEqual({
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		});
		expect("persistent" in astra.thinkingLevelMap).toBe(false);
	});

	it("宿主支持原生 persistent 时仅为满足条件的 Astra 附加 persistent 映射，管理页模型视图仍只显示 PI_LEVELS", async () => {
		enableNativeHostProbe();
		writeFixture(temp.dir, {
			services: [
				{
					name: "cpa",
					displayName: "Magpie",
					baseUrl: "https://cpa.test",
					enabled: ["codex/gpt-6.3-astra", "codex/gpt-6.2-sol", "codex/gpt-6.2-astra", "gpt-6.4-astra-completions"],
					overrides: { "gpt-6.4-astra-completions": { api: "openai-completions" } },
				},
			],
			auth: { cpa: { apiKey: "k-cpa" } },
			cache: {
				cpa: {
					fetchedAt: 1,
					codex: true,
					baseUrl: "https://cpa.test",
					models: [
						{ id: "codex/gpt-6.3-astra", ownedBy: "codex", reasoningLevels: ASTRA_LEVELS },
						{ id: "codex/gpt-6.2-sol", ownedBy: "codex", reasoningLevels: ASTRA_LEVELS },
						{ id: "codex/gpt-6.2-astra", ownedBy: "codex", reasoningLevels: ASTRA_LEVELS },
						{ id: "gpt-6.4-astra-completions", ownedBy: "openai", reasoningLevels: ASTRA_LEVELS },
					],
				},
			},
		});

		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.registerAll();

		const models = providers.get("cpa")?.models ?? [];
		const byId = (id: string) => models.find((m) => m.id === id) as any;

		// 原生映射值使用普通合法档位（优先 high）作为未经过主对话钩子请求的安全回退，不直接写 persistent
		expect(byId("codex/gpt-6.3-astra").thinkingLevelMap.persistent).toBe("high");
		expect(byId("codex/gpt-6.3-astra").thinkingLevelMap.max).toBe("max");
		expect(byId("codex/gpt-6.2-sol").thinkingLevelMap.persistent).toBeUndefined();
		expect(byId("codex/gpt-6.2-astra").thinkingLevelMap.persistent).toBeUndefined();
		expect(byId("gpt-6.4-astra-completions").thinkingLevelMap.persistent).toBeUndefined();

		// 管理页使用的 ResolvedModel / supportedLevels 不受影响
		const resolvedAstra = endpoints.models("cpa").find((m) => m.id === "codex/gpt-6.3-astra")!;
		expect((resolvedAstra.thinkingLevelMap.value as any)?.persistent).toBeUndefined();
		expect(supportedLevels(resolvedAstra.reasoning.value, resolvedAstra.thinkingLevelMap.value)).toEqual([
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);

		// refreshModels 返回的列表同样只给合规 Astra 带上安全回退映射
		const refreshed = (await providers.get("cpa")?.refreshModels?.({ allowNetwork: false, signal: new AbortController().signal } as never)) ?? [];
		const refreshedAstra = refreshed.find((m: any) => m.id === "codex/gpt-6.3-astra") as any;
		const refreshedSol = refreshed.find((m: any) => m.id === "codex/gpt-6.2-sol") as any;
		expect(refreshedAstra.thinkingLevelMap.persistent).toBe("high");
		expect(refreshedSol.thinkingLevelMap.persistent).toBeUndefined();
	});

	it("pickPersistentFallbackEffort 优先选择 high，不支持 high 时退到其他合法普通档位且不返回 persistent", () => {
		expect(pickPersistentFallbackEffort({ low: "low", medium: "medium", high: "high", max: "max" })).toBe("high");
		expect(pickPersistentFallbackEffort({ off: null, minimal: null, low: null, medium: "medium", high: null, max: "max" })).toBe("medium");
		expect(pickPersistentFallbackEffort({ off: null, minimal: null, low: null, medium: null, high: null, xhigh: "xhigh", max: "max" })).toBe("xhigh");
		expect(pickPersistentFallbackEffort({ off: null, minimal: null, low: null, medium: null, high: null, max: "max" })).toBe("max");
		expect(pickPersistentFallbackEffort(undefined)).toBe("high");
	});
});

describe("时间预算、12 小时刷新与请求体改造", () => {
	it("单轮 24 小时预算在工具循环中不重置，满 12 小时刷新一次，长休眠后从当前时间重算一轮，时钟回拨不误刷新", () => {
		const tracker = new PersistentTurnTracker();
		const t0 = Date.UTC(2026, 11, 15, 10, 0, 0);

		tracker.start(t0);
		const s0 = tracker.ensureAndAdvance(t0);
		expect(s0.deadlineAt).toBe(t0 + PERSISTENT_BUDGET_MS);
		expect(s0.refreshed).toBe(false);
		expect(formatUtcTime(s0.deadlineAt)).toBe("2026-12-16 10:00:00 UTC");

		// 11h 59m 59s：不刷新
		const beforeBoundary = t0 + PERSISTENT_REFRESH_INTERVAL_MS - 1000;
		const s1 = tracker.ensureAndAdvance(beforeBoundary);
		expect(s1.refreshed).toBe(false);
		expect(s1.deadlineAt).toBe(t0 + PERSISTENT_BUDGET_MS);

		// 时钟回拨：不误刷新
		const sBack = tracker.ensureAndAdvance(t0 - 60_000);
		expect(sBack.refreshed).toBe(false);
		expect(sBack.deadlineAt).toBe(t0 + PERSISTENT_BUDGET_MS);

		// 恰好满 12h：刷新为 now + 24h
		const at12h = t0 + PERSISTENT_REFRESH_INTERVAL_MS;
		const s2 = tracker.ensureAndAdvance(at12h);
		expect(s2.refreshed).toBe(true);
		expect(s2.refreshCount).toBe(1);
		expect(s2.deadlineAt).toBe(at12h + PERSISTENT_BUDGET_MS);
		expect(formatUtcTime(s2.deadlineAt)).toBe("2026-12-16 22:00:00 UTC");

		// 刷新后 5 分钟：不再重复刷新
		const s3 = tracker.ensureAndAdvance(at12h + 5 * 60_000);
		expect(s3.refreshed).toBe(false);
		expect(s3.deadlineAt).toBe(at12h + PERSISTENT_BUDGET_MS);

		// 休眠 30 小时后：只按当前时间重算一轮 24h 预算
		const afterSleep = at12h + 30 * 60 * 60 * 1000;
		const s4 = tracker.ensureAndAdvance(afterSleep);
		expect(s4.refreshed).toBe(true);
		expect(s4.refreshCount).toBe(2);
		expect(s4.deadlineAt).toBe(afterSleep + PERSISTENT_BUDGET_MS);
	});

	it("applyPersistentPayload 保留稳定前缀与历史 configuration_update，对齐末尾 configuration_update 并隔离非匹配请求", () => {
		const snapshot = {
			startedAt: Date.UTC(2026, 11, 15, 10, 0, 0),
			budgetStart: Date.UTC(2026, 11, 15, 10, 0, 0),
			deadlineAt: Date.UTC(2026, 11, 16, 10, 0, 0),
			currentTime: Date.UTC(2026, 11, 15, 10, 5, 0),
			refreshed: false,
			refreshCount: 0,
		};
		const developerText = buildPersistentDeveloperText(snapshot);
		expect(developerText).toContain("24-hour time budget");
		expect(developerText).toContain("Task deadline: 2026-12-16 10:00:00 UTC.");
		expect(developerText).toContain("Current time: 2026-12-15 10:05:00 UTC.");

		// 1. 普通 payload（无 configuration_update）
		const plain = {
			model: "codex/gpt-6.3-astra",
			reasoning: { effort: "max", summary: "concise" },
			input: [
				{ role: "developer", content: "base system prompt" },
				{ role: "user", content: [{ type: "input_text", text: "do work" }] },
			],
		};
		const plainOut = applyPersistentPayload(plain, {
			expectedModelId: "codex/gpt-6.3-astra",
			effort: "persistent",
			developerRole: "developer",
			developerText,
		}) as any;
		expect(plainOut.reasoning).toEqual({ effort: "persistent", summary: "concise" });
		expect(plainOut.include).toEqual(["reasoning.encrypted_content"]);
		expect(plainOut.input[0]).toEqual(plain.input[0]);
		expect(plainOut.input[1]).toEqual(plain.input[1]);
		expect(plainOut.input[2]).toEqual({ role: "developer", content: developerText });
		expect(plainOut.input.some((item: any) => item.type === "configuration_update")).toBe(false);
		// 原对象未被就地修改
		expect(plain.reasoning.effort).toBe("max");
		expect(plain.input).toHaveLength(2);

		// 2. 带历史与末尾 configuration_update（如 Pi 1.10.0 supportsMidConvoEffort=true）
		const midConvo = {
			model: "codex/gpt-6.3-astra",
			reasoning: { effort: "medium", summary: "auto" },
			include: ["reasoning.encrypted_content"],
			input: [
				{ role: "developer", content: "base system prompt" },
				{ role: "user", content: "turn 1" },
				{ type: "configuration_update", reasoning: { effort: "high" } },
				{ type: "message", role: "assistant", content: "ok" },
				{ role: "user", content: "turn 2" },
				{ type: "configuration_update", reasoning: { effort: "max" }, extra: "keep" },
			],
		};
		const midOut = applyPersistentPayload(midConvo, {
			expectedModelId: "codex/gpt-6.3-astra",
			effort: "persistent",
			developerRole: "developer",
			developerText,
		}) as any;
		// 保留 Pi 顶层 reasoning.effort="medium" 以维持前缀缓存，不覆盖为 persistent
		expect(midOut.reasoning).toEqual({ effort: "medium", summary: "auto" });
		expect(midOut.input[0]).toEqual(midConvo.input[0]);
		// 历史 configuration_update 原样保留在原位
		expect(midOut.input[2]).toEqual({ type: "configuration_update", reasoning: { effort: "high" } });
		// 末尾先是尾部 developer 提示，再是生效的 configuration_update=persistent（保留其他字段）
		expect(midOut.input[midOut.input.length - 2]).toEqual({ role: "developer", content: developerText });
		expect(midOut.input[midOut.input.length - 1]).toEqual({
			type: "configuration_update",
			reasoning: { effort: "persistent" },
			extra: "keep",
		});
		// 原对象与历史项未被就地修改
		expect((midConvo.input[5] as any).reasoning.effort).toBe("max");

		// 3. 仅有历史 configuration_update（末尾无当前项）或末尾有相邻两条更新时，不覆盖历史配置
		const historyOnly = {
			model: "codex/gpt-6.3-astra",
			reasoning: { effort: "medium", summary: "auto" },
			input: [
				{ role: "developer", content: "base system prompt" },
				{ type: "configuration_update", reasoning: { effort: "low" } },
				{ role: "user", content: "turn 2" },
			],
		};
		const historyOnlyOut = applyPersistentPayload(historyOnly, {
			expectedModelId: "codex/gpt-6.3-astra",
			effort: "persistent",
			developerRole: "developer",
			developerText,
		}) as any;
		expect(historyOnlyOut.reasoning).toEqual({ effort: "medium", summary: "auto" });
		expect(historyOnlyOut.input[1]).toEqual({ type: "configuration_update", reasoning: { effort: "low" } });
		expect(historyOnlyOut.input[historyOnlyOut.input.length - 2]).toEqual({ role: "developer", content: developerText });
		expect(historyOnlyOut.input[historyOnlyOut.input.length - 1]).toEqual({
			type: "configuration_update",
			reasoning: { effort: "persistent" },
		});

		const adjacentUpdates = {
			model: "codex/gpt-6.3-astra",
			reasoning: { effort: "medium", summary: "auto" },
			input: [
				{ role: "developer", content: "base system prompt" },
				{ type: "configuration_update", reasoning: { effort: "low" } },
				{ type: "configuration_update", reasoning: { effort: "high" } },
			],
		};
		const adjacentOut = applyPersistentPayload(adjacentUpdates, {
			expectedModelId: "codex/gpt-6.3-astra",
			effort: "persistent",
			developerRole: "developer",
			developerText,
		}) as any;
		expect(adjacentOut.reasoning).toEqual({ effort: "medium", summary: "auto" });
		// 仅替换最后一条，不误删前一条历史更新
		expect(adjacentOut.input[1]).toEqual({ type: "configuration_update", reasoning: { effort: "low" } });
		expect(adjacentOut.input[adjacentOut.input.length - 1]).toEqual({
			type: "configuration_update",
			reasoning: { effort: "persistent" },
		});

		// 4. 模型不匹配或非 Responses 请求体时不修改
		expect(
			applyPersistentPayload(
				{ ...plain, model: "codex/gpt-6.2-sol" },
				{ expectedModelId: "codex/gpt-6.3-astra", effort: "persistent", developerRole: "developer", developerText },
			),
		).toBeUndefined();
		expect(
			applyPersistentPayload(
				{ model: "codex/gpt-6.3-astra", messages: [] },
				{ expectedModelId: "codex/gpt-6.3-astra", effort: "persistent", developerRole: "developer", developerText },
			),
		).toBeUndefined();
	});
});

describe("/persistent 命令与生命周期（非原生宿主）", () => {
	it("默认关闭，支持无参数查询、status、help、非法参数提示、补全、on/off 切换与关闭无残留", async () => {
		let clock = Date.UTC(2026, 11, 15, 10, 0, 0);
		const h = createHarness({ now: () => clock });

		// 补全
		expect(h.getCompletions("")?.map((i) => i.value)).toEqual(["on", "off", "status", "help"]);
		expect(h.getCompletions("st")?.map((i) => i.value)).toEqual(["status"]);
		expect(h.getCompletions("zzz")).toBeNull();

		// 默认关闭，请求不被修改
		const basePayload = {
			model: "codex/gpt-6.3-astra",
			reasoning: { effort: "max", summary: "auto" },
			input: [{ role: "developer", content: "sys" }, { role: "user", content: "hi" }],
		};
		expect(h.emit("before_provider_request", { type: "before_provider_request", payload: basePayload })).toBeUndefined();

		// 无参数与 status 查询
		await h.runCommand("");
		expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("已关闭"), "info");
		await h.runCommand("help");
		expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("/persistent [on|off|status|help]"), "info");
		await h.runCommand("bogus");
		expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("未知参数"), "warning");

		// 开启
		await h.runCommand("on");
		expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith(PERSISTENT_STATUS_KEY, PERSISTENT_LEVEL);
		expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("已开启 Persistent 模式"), "info");

		// 用户任务开始 -> 工具循环不重置 -> 满 12h 刷新 -> settled 后新任务重开 24h
		h.emit("before_agent_start", { type: "before_agent_start", messageType: "user" });
		const req1 = h.emit("before_provider_request", { type: "before_provider_request", payload: basePayload }) as any;
		expect(req1.reasoning.effort).toBe("persistent");
		expect(req1.input[2].content).toContain("Task deadline: 2026-12-16 10:00:00 UTC.");
		expect(req1.input[2].content).toContain("Current time: 2026-12-15 10:00:00 UTC.");

		// 工具循环 2 小时后：截止时间不变，当前时间更新，稳定前缀 input[0] 不变
		clock += 2 * 60 * 60 * 1000;
		const req2 = h.emit("before_provider_request", { type: "before_provider_request", payload: basePayload }) as any;
		expect(req2.input[0]).toEqual(basePayload.input[0]);
		expect(req2.input[2].content).toContain("Task deadline: 2026-12-16 10:00:00 UTC.");
		expect(req2.input[2].content).toContain("Current time: 2026-12-15 12:00:00 UTC.");

		// 工具循环 12 小时后：截止时间刷新为 12-16 22:00:00 UTC
		clock = Date.UTC(2026, 11, 15, 22, 0, 0);
		const req3 = h.emit("before_provider_request", { type: "before_provider_request", payload: basePayload }) as any;
		expect(req3.input[2].content).toContain("Task deadline: 2026-12-16 22:00:00 UTC.");

		// status 显示当前任务截止时间与刷新次数
		await h.runCommand("status");
		expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("2026-12-16 22:00:00 UTC"), "info");
		expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("已刷新 1 次"), "info");

		// 用户中止或正常结束：清理当前轮次预算，不自动发消息续命；下一轮用户任务获得新 24h 预算
		h.emit("agent_settled", { type: "agent_settled", aborted: true });
		clock = Date.UTC(2026, 11, 16, 1, 0, 0);
		h.emit("before_agent_start", { type: "before_agent_start", messageType: "user" });
		const req4 = h.emit("before_provider_request", { type: "before_provider_request", payload: basePayload }) as any;
		expect(req4.input[2].content).toContain("Task deadline: 2026-12-17 01:00:00 UTC.");

		// 关闭后请求完全恢复、无残留
		await h.runCommand("off");
		expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith(PERSISTENT_STATUS_KEY, undefined);
		expect(h.emit("before_provider_request", { type: "before_provider_request", payload: basePayload })).toBeUndefined();
	});

	it("不支持的模型上拒绝 /persistent on，且切模型、切会话、退出、停用模型均自动清理，跨实例不泄漏", async () => {
		const s1 = createHarness();
		const s2 = createHarness();

		// 不支持的模型拒绝开启
		s1.ctx.model = makeModel("cpa", "codex/gpt-6.2-sol");
		await s1.runCommand("on");
		expect(s1.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("无法开启"), "warning");

		// 切回 Astra 并开启
		s1.ctx.model = makeModel("cpa", "codex/gpt-6.3-astra");
		await s1.runCommand("on");
		const payload = {
			model: "codex/gpt-6.3-astra",
			reasoning: { effort: "max" },
			input: [{ role: "developer", content: "sys" }, { role: "user", content: "hi" }],
		};
		expect(s1.emit("before_provider_request", { type: "before_provider_request", payload })).toBeDefined();
		// 会话 2 完全不受影响
		expect(s2.emit("before_provider_request", { type: "before_provider_request", payload })).toBeUndefined();

		// 切到另一个同样支持 Persistent 的 Astra 服务：命令模式仍自动清理
		const otherAstra = makeModel("alt", "gpt-6.4-astra");
		s1.ctx.model = otherAstra;
		s1.emit("model_select", { type: "model_select", model: otherAstra, previousModel: makeModel("cpa", "codex/gpt-6.3-astra"), source: "set" });
		expect(s1.emit("before_provider_request", { type: "before_provider_request", payload: { ...payload, model: "gpt-6.4-astra" } })).toBeUndefined();

		// 切回后重新开启，验证 session_start / session_shutdown 清理
		s1.ctx.model = makeModel("cpa", "codex/gpt-6.3-astra");
		await s1.runCommand("on");
		s1.emit("session_start", { type: "session_start", reason: "new" });
		expect(s1.emit("before_provider_request", { type: "before_provider_request", payload })).toBeUndefined();

		await s1.runCommand("on");
		s1.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		expect(s1.emit("before_provider_request", { type: "before_provider_request", payload })).toBeUndefined();

		// 运行期间停用该模型后，实时校验自动失效
		await s1.runCommand("on");
		s1.endpoints.setEnabled("cpa", "codex/gpt-6.3-astra", false);
		expect(s1.emit("before_provider_request", { type: "before_provider_request", payload })).toBeUndefined();
	});

	it("compat.supportsDeveloperRole === false 时使用 system 角色追加尾部提示", async () => {
		const h = createHarness();
		h.ctx.model = makeModel("cpa", "codex/gpt-6.3-astra", { compat: { supportsDeveloperRole: false } as any });
		await h.runCommand("on");
		const out = h.emit("before_provider_request", {
			type: "before_provider_request",
			payload: { model: "codex/gpt-6.3-astra", input: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }] },
		}) as any;
		expect(out.input[out.input.length - 1].role).toBe("system");
	});
});

describe("原生 persistent 思考档位与命令协同（Keel 宿主）", () => {
	it("/persistent on 调用 pi.setThinkingLevel('persistent')，/persistent off 恢复原档，手动切离即停", async () => {
		enableNativeHostProbe();
		let clock = Date.UTC(2026, 11, 15, 10, 0, 0);
		const h = createHarness({ now: () => clock, initialLevel: "high", nativeHost: true });

		// 开启时切到原生 persistent 档位并记住原档 high
		await h.runCommand("on");
		expect(h.setThinkingLevelCalls).toEqual(["persistent"]);
		expect(h.getThinkingLevel()).toBe("persistent");
		expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith(PERSISTENT_STATUS_KEY, PERSISTENT_LEVEL);

		// 开启后请求中，模型自带的安全映射是 high（未经过 before_provider_request 的摘要请求拿到 high），
		// 主对话请求经过 before_provider_request 后被改写为目录里的 persistent
		const registeredAstra = h.providers.get("cpa")?.models?.find((m) => m.id === "codex/gpt-6.3-astra") as any;
		expect(registeredAstra.thinkingLevelMap.persistent).toBe("high");
		const payload = {
			model: "codex/gpt-6.3-astra",
			reasoning: { effort: registeredAstra.thinkingLevelMap.persistent, summary: "auto" },
			input: [{ role: "developer", content: "sys" }, { role: "user", content: "work" }],
		};
		h.emit("before_agent_start", { type: "before_agent_start", messageType: "user" });
		const req = h.emit("before_provider_request", { type: "before_provider_request", payload }) as any;
		expect(req.reasoning.effort).toBe("persistent");
		expect(req.input[2].content).toContain("Task deadline: 2026-12-16 10:00:00 UTC.");

		// /persistent off 恢复回原档 high
		await h.runCommand("off");
		expect(h.getThinkingLevel()).toBe("high");
		expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith(PERSISTENT_STATUS_KEY, undefined);
		expect(h.emit("before_provider_request", { type: "before_provider_request", payload })).toBeUndefined();

		// 用户直接原生选择 persistent（不走 /persistent on），复用同一套预算和提示
		h.setThinkingLevelCalls.length = 0;
		h.setHostThinkingLevel("medium");
		h.setHostThinkingLevel("persistent");
		expect(h.setThinkingLevelCalls).toEqual([]);
		expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith(PERSISTENT_STATUS_KEY, PERSISTENT_LEVEL);

		clock += 1000;
		h.emit("before_agent_start", { type: "before_agent_start", messageType: "user" });
		const reqNative = h.emit("before_provider_request", { type: "before_provider_request", payload }) as any;
		expect(reqNative.reasoning.effort).toBe("persistent");
		expect(reqNative.input[2].content).toContain("Task deadline: 2026-12-16 10:00:01 UTC.");

		// 满 12 小时同样刷新
		clock += PERSISTENT_REFRESH_INTERVAL_MS;
		const reqNativeRefreshed = h.emit("before_provider_request", { type: "before_provider_request", payload }) as any;
		expect(reqNativeRefreshed.input[2].content).toContain("Task deadline: 2026-12-16 22:00:01 UTC.");

		// 用户手动切离 persistent（如 Shift+Tab 切到 low）：立即停止，不再注入
		h.setHostThinkingLevel("low");
		expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith(PERSISTENT_STATUS_KEY, undefined);
		expect(h.emit("before_provider_request", { type: "before_provider_request", payload })).toBeUndefined();

		// 原生进入且记住 medium 后，/persistent off 回到 medium
		h.setHostThinkingLevel("medium");
		h.setHostThinkingLevel("persistent");
		await h.runCommand("off");
		expect(h.getThinkingLevel()).toBe("medium");

		// 无原档记录时（直接处于 persistent），/persistent off 回退到合法最高档 max
		const h2 = createHarness({ now: () => clock, initialLevel: "persistent", nativeHost: true });
		await h2.runCommand("off");
		expect(h2.getThinkingLevel()).toBe("max");
		expect(h2.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("max"), "info");
	});

	it("原生 persistent 在切换另一 Astra 模型、session_start（含 reload/resume/fork）和 session_shutdown 时自动清除并恢复常规档位", async () => {
		enableNativeHostProbe();
		const h = createHarness({ initialLevel: "high", nativeHost: true });

		// 1. 开启原生 persistent 后，切到另一个同样支持 persistent 的 Astra 模型（模拟宿主未重置档位）
		await h.runCommand("on");
		expect(h.getThinkingLevel()).toBe("persistent");
		const altRegistered = h.providers.get("alt")?.models?.find((m) => m.id === "gpt-6.4-astra") as any;
		const altAstra = makeModel("alt", "gpt-6.4-astra", { thinkingLevelMap: altRegistered.thinkingLevelMap });
		h.ctx.model = altAstra;
		h.emit("model_select", {
			type: "model_select",
			model: altAstra,
			previousModel: makeModel("cpa", "codex/gpt-6.3-astra"),
			source: "set",
		});
		expect(h.getThinkingLevel()).toBe("high");
		expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith(PERSISTENT_STATUS_KEY, undefined);
		expect(
			h.emit("before_provider_request", {
				type: "before_provider_request",
				payload: { model: "gpt-6.4-astra", reasoning: { effort: "high" }, input: [{ role: "user", content: "hi" }] },
			}),
		).toBeUndefined();

		// 2. session_shutdown（退出 / reload / new / resume / fork）恢复到进入前的常规档位
		h.setHostThinkingLevel("medium");
		await h.runCommand("on");
		expect(h.getThinkingLevel()).toBe("persistent");
		h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		expect(h.getThinkingLevel()).toBe("medium");
		expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith(PERSISTENT_STATUS_KEY, undefined);

		// 3. session_start（startup / reload / new / resume / fork）收到历史遗留的 persistent 时自动退回常规档位，不沿用
		for (const reason of ["startup", "reload", "new", "resume", "fork"] as const) {
			const hHist = createHarness({ initialLevel: "persistent", nativeHost: true });
			hHist.emit("session_start", { type: "session_start", reason });
			expect(hHist.getThinkingLevel()).toBe("max");
			expect(
				hHist.emit("before_provider_request", {
					type: "before_provider_request",
					payload: { model: "codex/gpt-6.3-astra", reasoning: { effort: "max" }, input: [{ role: "user", content: "hi" }] },
				}),
			).toBeUndefined();
		}

		// 4. 运行期间停用模型后，尝试原生切入 persistent 会被立即退回原常规档位
		const hGuard = createHarness({ initialLevel: "high", nativeHost: true });
		hGuard.endpoints.setEnabled("cpa", "codex/gpt-6.3-astra", false);
		hGuard.setHostThinkingLevel("persistent");
		expect(hGuard.getThinkingLevel()).toBe("high");
		expect(
			hGuard.emit("before_provider_request", {
				type: "before_provider_request",
				payload: { model: "codex/gpt-6.3-astra", reasoning: { effort: "high" }, input: [{ role: "user", content: "hi" }] },
			}),
		).toBeUndefined();
	});

	it("默认关闭时高频钩子直接短路，不重解析全部模型；开启后仅按单模型解析", async () => {
		const h = createHarness();
		const modelsSpy = vi.spyOn(h.endpoints, "models");
		const modelSpy = vi.spyOn(h.endpoints, "model");
		const payload = {
			model: "codex/gpt-6.3-astra",
			reasoning: { effort: "max" },
			input: [{ role: "developer", content: "sys" }, { role: "user", content: "hi" }],
		};

		// 默认关闭时各高频事件零解析
		h.emit("session_start", { type: "session_start", reason: "startup" });
		h.emit("model_select", { type: "model_select", model: h.ctx.model, previousModel: undefined, source: "set" });
		h.setHostThinkingLevel("high");
		h.setHostThinkingLevel("max");
		h.emit("before_agent_start", { type: "before_agent_start", messageType: "user" });
		expect(h.emit("before_provider_request", { type: "before_provider_request", payload })).toBeUndefined();
		expect(modelsSpy).not.toHaveBeenCalled();
		expect(modelSpy).not.toHaveBeenCalled();

		// 开启后只走单模型解析，仍不触发全量 endpoints.models()
		await h.runCommand("on");
		h.emit("before_agent_start", { type: "before_agent_start", messageType: "user" });
		expect(h.emit("before_provider_request", { type: "before_provider_request", payload })).toBeDefined();
		expect(modelsSpy).not.toHaveBeenCalled();
		expect(modelSpy).toHaveBeenCalled();
	});

	it("pickRestoreThinkingLevel 优先恢复合法原档，否则挑选模型合法最高非 persistent 档位", () => {
		expect(pickRestoreThinkingLevel("medium", ["low", "medium", "high", "max", "persistent"])).toBe("medium");
		expect(pickRestoreThinkingLevel("max", ["low", "medium", "high", "persistent"])).toBe("high");
		expect(pickRestoreThinkingLevel(undefined, ["low", "medium", "high", "xhigh", "max", "persistent"])).toBe("max");
		expect(pickRestoreThinkingLevel("persistent", ["low", "medium", "persistent"])).toBe("medium");
	});
});
