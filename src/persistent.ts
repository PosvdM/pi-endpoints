import { type Api, getSupportedThinkingLevels, type Model, type ThinkingLevel, type ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Catalog, CatalogModel } from "./catalog.ts";
import { normalizeRoot, type ServiceConfig } from "./service.ts";
import type { Endpoints } from "./endpoints.ts";
import { baseUrlFor, isChatModel, type ResolvedModel } from "./resolve.ts";

/** 原生思考档位名与服务端目录里用于标识 Persistent 模式的档位名。 */
export const PERSISTENT_LEVEL = "persistent";

/** 单轮用户任务的默认时间预算（24 小时）。 */
export const PERSISTENT_BUDGET_MS = 24 * 60 * 60 * 1000;

/** 按 Codex 规则刷新截止时间的间隔（12 小时）。 */
export const PERSISTENT_REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000;

/** 状态栏键名。 */
export const PERSISTENT_STATUS_KEY = "pi-endpoints-persistent";

/** 退出原生 persistent 档位且没有可恢复原档时，按从高到低挑选合法的非 persistent 档位。 */
const FALLBACK_RESTORE_LEVELS = ["max", "xhigh", "high", "medium", "low", "minimal", "off"] as const;

/** 原生 `thinkingLevelMap.persistent` 的安全常规回退顺序（优先 `high`）。 */
const FALLBACK_NATIVE_MAP_LEVELS = ["high", "medium", "xhigh", "max", "low", "minimal"] as const;

const FIXED_LEVEL_SUFFIX = /-(minimal|low|medium|high|xhigh|max)$/i;
const ASTRA_MODEL = /^gpt-(\d+(?:\.\d+)*)-astra(?:$|-)/i;
const HTTP_URL = /^https?:\/\/./i;

/** Persistent 模式随请求附带的长任务指令，不包含宿主未提供的外部时钟工具名。 */
export const PERSISTENT_INSTRUCTIONS = [
	"# Persistent Mode",
	"",
	"You are operating in Persistent mode with a 24-hour time budget for the current user task.",
	"Work thoroughly and methodically until the task is complete and verified. Do not stop prematurely when further investigation, implementation, testing, or review within scope would meaningfully improve the result.",
	"Before ending your response, verify whether all requested goals, edge cases, and checks are genuinely complete. If concrete improvements or verifications remain within scope, continue working rather than returning an incomplete answer.",
	"Track progress against the task deadline and current time provided below, and wrap up cleanly with a complete summary before the deadline.",
].join("\n");

export type PersistentSupport =
	| { supported: true; effort: string; service: string; modelId: string }
	| { supported: false; reason: string };

export interface PersistentTurnState {
	readonly startedAt: number;
	budgetStart: number;
	deadlineAt: number;
	refreshCount: number;
}

export interface PersistentTurnSnapshot {
	startedAt: number;
	budgetStart: number;
	deadlineAt: number;
	currentTime: number;
	refreshed: boolean;
	refreshCount: number;
}

type SupportedLevelsFn = (model: Model<Api>) => readonly string[];
type ModelRef = Pick<Model<Api>, "provider" | "id"> & {
	api?: string;
	baseUrl?: string;
	compat?: unknown;
	reasoning?: boolean;
	thinkingLevelMap?: unknown;
};

let getSupportedLevelsImpl: SupportedLevelsFn = getSupportedThinkingLevels as SupportedLevelsFn;

/** 测试用：替换宿主思考档位探测函数，以便在标准 pi 依赖下覆盖原生 persistent 路径。 */
export function setSupportedThinkingLevelsForTest(fn: SupportedLevelsFn | undefined): void {
	getSupportedLevelsImpl = fn ?? (getSupportedThinkingLevels as SupportedLevelsFn);
}

const NATIVE_PERSISTENT_PROBE = {
	reasoning: true,
	thinkingLevelMap: { [PERSISTENT_LEVEL]: "high" },
} as unknown as Model<Api>;

/**
 * 为原生 `thinkingLevelMap.persistent` 选择安全的常规回退值（优先 `high`）。
 * 未经过主对话 `before_provider_request` 钩子的请求（如压缩、分支摘要）直接使用该值，避免误发 `effort=persistent`。
 */
export function pickPersistentFallbackEffort(map: ThinkingLevelMap | undefined): string {
	for (const level of FALLBACK_NATIVE_MAP_LEVELS) {
		const mapped = map?.[level];
		if (typeof mapped === "string") {
			const trimmed = mapped.trim();
			if (trimmed && trimmed.toLowerCase() !== PERSISTENT_LEVEL) return trimmed;
		} else if (mapped === undefined && level !== "xhigh" && level !== "max") {
			return level;
		}
	}
	return "high";
}

/** 探测当前宿主 pi 是否对带 `thinkingLevelMap.persistent` 的模型提供原生 `persistent` 档位。 */
export function hostSupportsNativePersistent(): boolean {
	try {
		return getSupportedLevelsImpl(NATIVE_PERSISTENT_PROBE).includes(PERSISTENT_LEVEL);
	} catch {
		return false;
	}
}

/** 当前模型实例在宿主中是否可选原生 `persistent` 档位。 */
export function modelSupportsNativePersistent(model: ModelRef | undefined): boolean {
	if (!model) return false;
	try {
		return getSupportedLevelsImpl(model as Model<Api>).includes(PERSISTENT_LEVEL);
	} catch {
		return false;
	}
}

function supportedThinkingLevelsOf(model: ModelRef | undefined): readonly string[] {
	if (!model) return [];
	try {
		return getSupportedLevelsImpl(model as Model<Api>);
	} catch {
		return [];
	}
}

/**
 * 判断模型 ID 是否为 GPT-6.3 Astra 或后续 Astra（兼容路径前缀和日期/变体后缀，排除固定思考档位别名）。
 */
export function isAstraPersistentModelId(id: string): boolean {
	const bare = id.slice(id.lastIndexOf("/") + 1).trim();
	if (!bare || FIXED_LEVEL_SUFFIX.test(bare)) return false;
	const match = ASTRA_MODEL.exec(bare);
	if (!match) return false;
	return compareVersion(match[1], "6.3") >= 0;
}

function compareVersion(a: string, b: string): number {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	const len = Math.max(pa.length, pb.length);
	for (let i = 0; i < len; i++) {
		const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (diff !== 0) return Math.sign(diff);
	}
	return 0;
}

/** 读取服务端目录里为该模型列出的 `persistent` 思考档位原值。 */
export function catalogPersistentEffort(model: CatalogModel | undefined): string | undefined {
	if (!model?.reasoningLevels) return undefined;
	for (const level of model.reasoningLevels) {
		const trimmed = level.trim();
		if (trimmed.toLowerCase() === PERSISTENT_LEVEL) return trimmed;
	}
	return undefined;
}

function manualPersistentDisabled(service: ServiceConfig, modelId: string): boolean {
	const map = service.overrides[modelId]?.thinkingLevelMap as Record<string, unknown> | undefined;
	return map?.[PERSISTENT_LEVEL] === null;
}

function trimTrailingSlashes(url: string): string {
	return url.trim().replace(/\/+$/, "");
}

/** 校验目录缓存明确来自当前服务根地址，排除缺少 `baseUrl` 的旧缓存或已换地址的旧缓存。 */
function catalogMatchesService(service: ServiceConfig, catalog: Catalog | undefined): catalog is Catalog {
	const serviceRoot = normalizeRoot(service.baseUrl);
	if (!HTTP_URL.test(serviceRoot) || !catalog?.baseUrl) return false;
	return normalizeRoot(catalog.baseUrl) === serviceRoot;
}

/** 校验模型实际调用地址与当前服务的 `openai-responses` 地址一致，防止手动覆写到其他地址时沿用原服务目录声明。 */
function responsesBaseUrlMatches(service: ServiceConfig, actualBaseUrl: string | undefined): boolean {
	if (!actualBaseUrl) return false;
	const serviceRoot = normalizeRoot(service.baseUrl);
	if (!HTTP_URL.test(serviceRoot)) return false;
	return trimTrailingSlashes(actualBaseUrl) === baseUrlFor(serviceRoot, "openai-responses");
}

/**
 * 注册模型和运行期共用的支持条件判断：仅允许 pi-endpoints 已启用、协议为 openai-responses、
 * 开启了思考调节、未被手动禁用 persistent、目录来源与实际调用地址均匹配当前服务、
 * 且服务端目录明确列出 persistent 的 GPT-6.3 及后续 Astra。
 */
export function persistentEffortForModel(
	service: ServiceConfig,
	resolved: ResolvedModel,
	catalog: Catalog | undefined,
): string | undefined {
	if (service.disabled) return undefined;
	if (!service.enabled.includes(resolved.id)) return undefined;
	if (!isChatModel(resolved)) return undefined;
	if (resolved.api.value !== "openai-responses") return undefined;
	if (!isAstraPersistentModelId(resolved.id)) return undefined;
	if (!resolved.reasoning.value) return undefined;
	if (manualPersistentDisabled(service, resolved.id)) return undefined;
	if (!catalogMatchesService(service, catalog)) return undefined;
	if (!responsesBaseUrlMatches(service, resolved.baseUrl.value)) return undefined;
	const catalogModel = catalog.models.find((item) => item.id === resolved.id);
	return catalogPersistentEffort(catalogModel);
}

/** 检查当前会话模型是否满足 Persistent 模式的支持条件，不满足时返回明确原因。 */
export function checkPersistentSupport(endpoints: Endpoints, model: ModelRef | undefined): PersistentSupport {
	if (!model) return { supported: false, reason: "当前会话没有选中模型" };
	const service = endpoints.service(model.provider);
	if (!service) return { supported: false, reason: "当前模型不属于 pi-endpoints 管理的服务" };
	if (service.disabled) return { supported: false, reason: `服务 ${service.name} 已停用` };
	if (!service.enabled.includes(model.id)) return { supported: false, reason: `模型 ${model.id} 未在 pi-endpoints 中启用` };
	if (!endpoints.apiKey(service.name)) return { supported: false, reason: `服务 ${service.name} 尚未设置密钥` };

	const resolved = endpoints.model(service.name, model.id);
	if (!resolved || !isChatModel(resolved)) return { supported: false, reason: `模型 ${model.id} 不是可用的对话模型` };

	const effectiveApi = model.api ?? resolved.api.value;
	if (resolved.api.value !== "openai-responses" || effectiveApi !== "openai-responses") {
		return { supported: false, reason: `Persistent 模式仅支持 openai-responses 协议（当前为 ${effectiveApi}）` };
	}
	if (!isAstraPersistentModelId(model.id)) {
		return { supported: false, reason: `模型 ${model.id} 不是支持 Persistent 模式的 GPT-6.3 及后续 Astra 模型` };
	}
	if (!resolved.reasoning.value) {
		return { supported: false, reason: `模型 ${model.id} 已关闭思考调节，无法启用 Persistent 模式` };
	}
	if (manualPersistentDisabled(service, model.id)) {
		return { supported: false, reason: `模型 ${model.id} 在手动配置中禁用了 persistent 档位` };
	}

	const catalog = endpoints.catalog(service.name);
	if (!catalogMatchesService(service, catalog)) {
		return { supported: false, reason: `服务 ${service.name} 的目录缓存与当前服务地址不一致，请刷新目录` };
	}
	if (!responsesBaseUrlMatches(service, resolved.baseUrl.value) || (model.baseUrl !== undefined && !responsesBaseUrlMatches(service, model.baseUrl))) {
		return { supported: false, reason: `模型 ${model.id} 的调用地址与服务 ${service.name} 不一致，无法确认服务端支持 persistent` };
	}

	const catalogModel = catalog.models.find((item) => item.id === model.id);
	const effort = catalogPersistentEffort(catalogModel);
	if (!effort) {
		return { supported: false, reason: `服务 ${service.name} 的目录未列出 ${model.id} 的 persistent 思考档位` };
	}
	return { supported: true, effort, service: service.name, modelId: model.id };
}

/** 格式化为无歧义的 UTC 时间串，如 `2026-12-16 10:30:00 UTC`。 */
export function formatUtcTime(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`;
}

/**
 * 跟踪单轮用户任务的 24 小时时间预算与 12 小时刷新。
 * 工具循环期间保持同一轮预算不重置；距上次锚点满 12 小时后在下次模型请求时从当前时间重算一轮 24 小时截止时间。
 */
export class PersistentTurnTracker {
	private state: PersistentTurnState | undefined;

	current(): PersistentTurnState | undefined {
		return this.state ? { ...this.state } : undefined;
	}

	start(now: number): PersistentTurnState {
		this.state = {
			startedAt: now,
			budgetStart: now,
			deadlineAt: now + PERSISTENT_BUDGET_MS,
			refreshCount: 0,
		};
		return { ...this.state };
	}

	ensureAndAdvance(now: number): PersistentTurnSnapshot {
		if (!this.state) {
			const started = this.start(now);
			return { ...started, currentTime: now, refreshed: false };
		}
		let refreshed = false;
		if (now - this.state.budgetStart >= PERSISTENT_REFRESH_INTERVAL_MS) {
			// 长时间休眠后直接以当前时间为新锚点发放一轮 24 小时预算，不补发错过的刷新。
			this.state.budgetStart = now;
			this.state.deadlineAt = now + PERSISTENT_BUDGET_MS;
			this.state.refreshCount += 1;
			refreshed = true;
		}
		return { ...this.state, currentTime: now, refreshed };
	}

	reset(): void {
		this.state = undefined;
	}
}

/** 组装追加到请求末尾的 Persistent 指令、截止时间与当前时间提示。 */
export function buildPersistentDeveloperText(snapshot: PersistentTurnSnapshot): string {
	return [
		PERSISTENT_INSTRUCTIONS,
		"",
		`Task deadline: ${formatUtcTime(snapshot.deadlineAt)}.`,
		`Current time: ${formatUtcTime(snapshot.currentTime)}.`,
	].join("\n");
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 在 OpenAI Responses 请求体真正发出前应用 Persistent 参数与尾部时间指令。
 * - 不修改原 `input[0]` 或任何历史消息，避免破坏稳定前缀缓存。
 * - 若请求已使用 `configuration_update`（例如 `supportsMidConvoEffort` 路径），保留 Pi 的顶层 `reasoning.effort`
 *   和全部历史 `configuration_update`，仅在尾部提示后由末尾 `configuration_update` 传递当前生效的 `effort`。
 * - 普通路径（无 `configuration_update`）直接设置顶层 `reasoning.effort`，并确保 `include` 含 `reasoning.encrypted_content`。
 * - 追加尾部 `developer`（或 `system`）消息，不写入会话历史，关闭后无残留。
 */
export function applyPersistentPayload(
	payload: unknown,
	options: {
		expectedModelId: string;
		effort: string;
		developerRole: "developer" | "system";
		developerText: string;
	},
): unknown {
	if (!isPlainObject(payload)) return undefined;
	if (typeof payload.model === "string" && payload.model !== options.expectedModelId) return undefined;
	if (!Array.isArray(payload.input)) return undefined;

	const existingReasoning = isPlainObject(payload.reasoning) ? payload.reasoning : undefined;
	const existingInclude = Array.isArray(payload.include) ? payload.include : [];
	const include = existingInclude.includes("reasoning.encrypted_content")
		? existingInclude
		: [...existingInclude, "reasoning.encrypted_content"];

	// 仅识别并替换最后一条属于当前请求的 configuration_update，历史 configuration_update 原样保留在原位。
	const baseInput = payload.input.slice();
	let trailingConfigUpdate: Record<string, unknown> | undefined;
	const last = baseInput[baseInput.length - 1];
	if (isPlainObject(last) && last.type === "configuration_update") {
		trailingConfigUpdate = baseInput.pop() as Record<string, unknown>;
	}
	const hasHistoricalConfigUpdate = baseInput.some((item) => isPlainObject(item) && item.type === "configuration_update");
	const usesConfigUpdate = trailingConfigUpdate !== undefined || hasHistoricalConfigUpdate;

	const reasoning = usesConfigUpdate
		? {
				...existingReasoning,
				summary: existingReasoning?.summary ?? "auto",
			}
		: {
				...existingReasoning,
				effort: options.effort,
				summary: existingReasoning?.summary ?? "auto",
			};

	const input: unknown[] = [
		...baseInput,
		{
			role: options.developerRole,
			content: options.developerText,
		},
	];
	if (usesConfigUpdate) {
		const existingUpdateReasoning = isPlainObject(trailingConfigUpdate?.reasoning)
			? (trailingConfigUpdate.reasoning as Record<string, unknown>)
			: undefined;
		input.push({
			...(trailingConfigUpdate ?? {}),
			type: "configuration_update",
			reasoning: {
				...existingUpdateReasoning,
				effort: options.effort,
			},
		});
	}

	return {
		...payload,
		reasoning,
		include,
		input,
	};
}

/** 选择退出原生 `persistent` 档位后要恢复的合法思考档位：优先原档，否则取该模型合法最高档。 */
export function pickRestoreThinkingLevel(previous: string | undefined, supported: readonly string[]): string {
	const nonPersistent = supported.filter((level) => level !== PERSISTENT_LEVEL);
	if (previous && previous !== PERSISTENT_LEVEL && nonPersistent.includes(previous)) return previous;
	for (const candidate of FALLBACK_RESTORE_LEVELS) {
		if (nonPersistent.includes(candidate)) return candidate;
	}
	return nonPersistent[nonPersistent.length - 1] ?? "high";
}

function getThinkingLevelSafe(pi: ExtensionAPI): string | undefined {
	try {
		return pi.getThinkingLevel?.() as string | undefined;
	} catch {
		return undefined;
	}
}

function setThinkingLevelSafe(pi: ExtensionAPI, level: string): void {
	try {
		pi.setThinkingLevel?.(level as ThinkingLevel);
	} catch {
		// 忽略失效上下文或不支持修改思考档位的环境。
	}
}

function notifySafe(ctx: ExtensionContext | undefined, message: string, level: "info" | "warning" | "error"): void {
	try {
		ctx?.ui?.notify?.(message, level);
	} catch {
		// 忽略失效上下文或无界面环境。
	}
}

function setStatusSafe(ctx: ExtensionContext | undefined, text: string | undefined): void {
	try {
		if (ctx?.hasUI) ctx.ui?.setStatus?.(PERSISTENT_STATUS_KEY, text);
	} catch {
		// 忽略失效上下文或无界面环境。
	}
}

const COMMAND_OPTIONS = [
	{ value: "on", label: "on", description: "为当前会话的当前 Astra 模型开启 Persistent 模式" },
	{ value: "off", label: "off", description: "关闭当前会话的 Persistent 模式" },
	{ value: "status", label: "status", description: "查看当前会话的 Persistent 模式状态" },
	{ value: "help", label: "help", description: "查看 /persistent 用法说明" },
];

type ActiveResolution =
	| { active: true; mode: "native" | "command"; support: Extract<PersistentSupport, { supported: true }> }
	| { active: false; mode: undefined; support: PersistentSupport };

export interface RegisterPersistentOptions {
	now?: () => number;
}

/**
 * 为当前插件实例（单会话作用域）注册 `/persistent` 命令及请求、时间预算和状态隔离钩子。
 * 所有运行期状态保存在闭包内，不持久化到配置或会话历史，不跨会话或跨模型泄漏。
 */
export function registerPersistent(pi: ExtensionAPI, endpoints: Endpoints, options: RegisterPersistentOptions = {}): void {
	const now = options.now ?? (() => Date.now());
	const turn = new PersistentTurnTracker();
	/** 仅在未走原生 `persistent` 档位时使用的会话内目标（服务名 + 模型 ID）。 */
	let commandTarget: { provider: string; id: string } | undefined;
	/** 切入原生 `persistent` 档位前的思考档位，用于 `/persistent off` 与自动清理时恢复。 */
	let previousThinkingLevel: string | undefined;
	/** 记录当前是否向状态栏写入了 `persistent`，用于默认关闭时的 O(1) 短路。 */
	let statusShown = false;

	const syncStatus = (ctx: ExtensionContext | undefined, active: boolean): void => {
		if (!active && !statusShown) return;
		statusShown = active;
		setStatusSafe(ctx, active ? PERSISTENT_LEVEL : undefined);
	};

	const clearAll = (ctx?: ExtensionContext): void => {
		commandTarget = undefined;
		previousThinkingLevel = undefined;
		turn.reset();
		syncStatus(ctx, false);
	};

	const leaveNativePersistent = (
		ctx: ExtensionContext | undefined,
		model: ModelRef | undefined,
		preferred?: string,
	): string | undefined => {
		if (getThinkingLevelSafe(pi) !== PERSISTENT_LEVEL) return undefined;
		const restore = pickRestoreThinkingLevel(preferred ?? previousThinkingLevel, supportedThinkingLevelsOf(model));
		clearAll(ctx);
		setThinkingLevelSafe(pi, restore);
		return restore;
	};

	const hasActiveIntent = (model: ModelRef | undefined, thinkingLevelOverride?: string): boolean => {
		const level = thinkingLevelOverride ?? getThinkingLevelSafe(pi);
		if (level === PERSISTENT_LEVEL) return true;
		if (!commandTarget) return false;
		if (model && commandTarget.provider === model.provider && commandTarget.id === model.id) return true;
		commandTarget = undefined;
		turn.reset();
		return false;
	};

	const resolveActive = (model: ModelRef | undefined, thinkingLevelOverride?: string): ActiveResolution => {
		const support = checkPersistentSupport(endpoints, model);
		if (!support.supported) {
			if (commandTarget && (!model || (commandTarget.provider === model.provider && commandTarget.id === model.id))) {
				commandTarget = undefined;
				turn.reset();
			}
			return { active: false, mode: undefined, support };
		}
		const level = thinkingLevelOverride ?? getThinkingLevelSafe(pi);
		if (level === PERSISTENT_LEVEL) {
			return { active: true, mode: "native", support };
		}
		if (commandTarget && commandTarget.provider === support.service && commandTarget.id === support.modelId) {
			return { active: true, mode: "command", support };
		}
		return { active: false, mode: undefined, support };
	};

	pi.on("session_start", (_event, ctx) => {
		// 启动、重载、新建、恢复或分支会话都不沿用历史里的 persistent，统一清理并退回合法常规档位。
		const hadPersistentLevel = getThinkingLevelSafe(pi) === PERSISTENT_LEVEL;
		clearAll(ctx);
		setStatusSafe(ctx, undefined);
		if (hadPersistentLevel) {
			setThinkingLevelSafe(pi, pickRestoreThinkingLevel(undefined, supportedThinkingLevelsOf(ctx.model)));
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const prev = previousThinkingLevel;
		if (getThinkingLevelSafe(pi) === PERSISTENT_LEVEL) {
			leaveNativePersistent(ctx, ctx.model, prev);
		} else {
			clearAll(ctx);
		}
	});

	pi.on("session_tree", () => {
		turn.reset();
	});

	pi.on("model_select", (event, ctx) => {
		const prev = previousThinkingLevel;
		if (getThinkingLevelSafe(pi) === PERSISTENT_LEVEL) {
			leaveNativePersistent(ctx, event.model, prev);
		} else {
			clearAll(ctx);
		}
	});

	pi.on("thinking_level_select", (event, ctx) => {
		const level = event.level as string;
		const previousLevel = event.previousLevel as string;
		if (level === PERSISTENT_LEVEL) {
			if (previousLevel && previousLevel !== PERSISTENT_LEVEL) previousThinkingLevel = previousLevel;
			const state = resolveActive(ctx.model, level);
			if (state.active) {
				commandTarget = undefined;
				syncStatus(ctx, true);
			} else {
				leaveNativePersistent(ctx, ctx.model, previousLevel);
			}
			return;
		}
		if (previousLevel === PERSISTENT_LEVEL) {
			clearAll(ctx);
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!hasActiveIntent(ctx.model)) {
			if (turn.current()) turn.reset();
			syncStatus(ctx, false);
			return;
		}
		const state = resolveActive(ctx.model);
		syncStatus(ctx, state.active);
		if (!state.active) {
			turn.reset();
			return;
		}
		// 仅在新一轮用户任务开始时（或尚未建立轮次锚点时）建立 24 小时预算；工具循环不触发本事件。
		if (event.messageType === "user" || !turn.current()) {
			turn.start(now());
		}
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (!hasActiveIntent(ctx.model)) {
			syncStatus(ctx, false);
			return undefined;
		}
		const state = resolveActive(ctx.model);
		syncStatus(ctx, state.active);
		if (!state.active || !ctx.model) return undefined;
		const snapshot = turn.ensureAndAdvance(now());
		const compat = ctx.model.compat as { supportsDeveloperRole?: boolean } | undefined;
		const developerRole = compat?.supportsDeveloperRole === false ? "system" : "developer";
		return applyPersistentPayload(event.payload, {
			expectedModelId: ctx.model.id,
			effort: state.support.effort,
			developerRole,
			developerText: buildPersistentDeveloperText(snapshot),
		});
	});

	pi.on("agent_settled", () => {
		turn.reset();
	});

	pi.registerCommand("persistent", {
		description: "切换或查看当前会话的 Astra Persistent 模式（on / off / status）",
		getArgumentCompletions: (prefix: string) => {
			const needle = prefix.trim().toLowerCase();
			const matched = COMMAND_OPTIONS.filter((item) => item.value.startsWith(needle));
			return matched.length ? matched : null;
		},
		handler: async (args, ctx) => {
			const sub = args.trim().toLowerCase();
			if (sub === "" || sub === "status") {
				notifySafe(ctx, formatStatusMessage(ctx.model, resolveActive(ctx.model), turn.current()), "info");
				return;
			}
			if (sub === "help" || sub === "-h" || sub === "--help") {
				notifySafe(ctx, formatHelpMessage(), "info");
				return;
			}
			if (sub === "on") {
				const support = checkPersistentSupport(endpoints, ctx.model);
				if (!support.supported) {
					notifySafe(ctx, `无法开启 Persistent 模式：${support.reason}。`, "warning");
					return;
				}
				const label = `${support.service}/${support.modelId}`;
				if (modelSupportsNativePersistent(ctx.model)) {
					const currentLevel = getThinkingLevelSafe(pi);
					if (currentLevel === PERSISTENT_LEVEL) {
						commandTarget = undefined;
						syncStatus(ctx, true);
						notifySafe(ctx, `Persistent 模式已开启（原生 persistent 档位，${label}）。`, "info");
						return;
					}
					const saved = currentLevel && currentLevel !== PERSISTENT_LEVEL ? currentLevel : previousThinkingLevel;
					previousThinkingLevel = saved;
					setThinkingLevelSafe(pi, PERSISTENT_LEVEL);
					if (getThinkingLevelSafe(pi) === PERSISTENT_LEVEL) {
						commandTarget = undefined;
						syncStatus(ctx, true);
						notifySafe(
							ctx,
							`已开启 Persistent 模式（原生 persistent 档位，${label}；单轮 24 小时预算，每 12 小时刷新）。用 /persistent off 或切换思考档位关闭。`,
							"info",
						);
						return;
					}
					previousThinkingLevel = undefined;
				}
				if (commandTarget && commandTarget.provider === support.service && commandTarget.id === support.modelId) {
					syncStatus(ctx, true);
					notifySafe(ctx, `Persistent 模式已开启（${label}，reasoning.effort=${support.effort}）。`, "info");
					return;
				}
				commandTarget = { provider: support.service, id: support.modelId };
				turn.reset();
				syncStatus(ctx, true);
				notifySafe(
					ctx,
					`已开启 Persistent 模式（${label}，请求使用 reasoning.effort=${support.effort}；单轮 24 小时预算，每 12 小时刷新）。仅当前会话当前模型生效，切模型或退出自动关闭。`,
					"info",
				);
				return;
			}
			if (sub === "off") {
				const restored = leaveNativePersistent(ctx, ctx.model);
				if (restored) {
					notifySafe(ctx, `已关闭 Persistent 模式，思考档位已恢复为 ${restored}。`, "info");
					return;
				}
				if (commandTarget) {
					clearAll(ctx);
					notifySafe(ctx, "已关闭 Persistent 模式，已恢复常规思考档位。", "info");
					return;
				}
				clearAll(ctx);
				notifySafe(ctx, "Persistent 模式当前未开启。", "info");
				return;
			}
			notifySafe(ctx, `未知参数：${args.trim()}。用法：/persistent [on|off|status|help]`, "warning");
		},
	});
}

function formatStatusMessage(
	model: ModelRef | undefined,
	state: ActiveResolution,
	activeTurn: PersistentTurnState | undefined,
): string {
	const modelLabel = model ? `${model.provider}/${model.id}` : "未选中模型";
	if (state.active) {
		const modeLabel = state.mode === "native" ? "原生 persistent 档位" : "当前会话命令开启";
		const budgetText = activeTurn
			? `当前任务截止时间：${formatUtcTime(activeTurn.deadlineAt)}${activeTurn.refreshCount > 0 ? `（已刷新 ${activeTurn.refreshCount} 次）` : ""}`
			: "单轮 24 小时预算（每 12 小时刷新），发送任务后开始计时";
		return `Persistent 模式：已开启（${modeLabel}，模型 ${modelLabel}，reasoning.effort=${state.support.effort}）。${budgetText}。用 /persistent off 关闭。`;
	}
	if (state.support.supported) {
		const nativeHint = modelSupportsNativePersistent(model) ? "，也可直接选择原生 persistent 档位" : "";
		return `Persistent 模式：已关闭（当前模型 ${modelLabel} 支持开启，默认关闭）。用 /persistent on 开启${nativeHint}。`;
	}
	return `Persistent 模式：已关闭（当前模型 ${modelLabel} 不支持：${state.support.reason}）。用法：/persistent [on|off|status|help]`;
}

function formatHelpMessage(): string {
	return [
		"用法：/persistent [on|off|status|help]",
		"- /persistent 或 /persistent status：查看当前状态",
		"- /persistent on：为当前会话的当前模型开启 Persistent 模式（单轮 24 小时预算，每 12 小时刷新）",
		"- /persistent off：关闭 Persistent 模式并恢复常规思考档位",
		"限制：仅对 pi-endpoints 已启用、目录列出 persistent 的 GPT-6.3 及后续 Astra（openai-responses）生效；仅当前会话生效，切模型、切会话或退出自动清理。",
	].join("\n");
}
