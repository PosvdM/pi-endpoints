import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { Catalog } from "./catalog.ts";
import type { Replacement } from "./family.ts";
import { readJson, writeJson } from "./json-file.ts";
import type { ModelsDevFile } from "./modelsdev.ts";
import { dict, isRecord, normalizeService, type ServiceConfig } from "./service.ts";

export { DEFAULT_API, dict, type ModelOverride, normalizeRoot, normalizeService, type ServiceConfig } from "./service.ts";

export interface EndpointsConfig {
	services: ServiceConfig[];
}

type AuthFile = Record<string, { apiKey: string }>;
type CacheFile = Record<string, Catalog>;

export function configPath(): string {
	return join(getAgentDir(), "endpoints.json");
}

export function authPath(): string {
	return join(getAgentDir(), "endpoints-auth.json");
}

export function cachePath(): string {
	return join(getAgentDir(), "endpoints-cache.json");
}

export function modelsDevPath(): string {
	return join(getAgentDir(), "endpoints-modelsdev.json");
}

export function statePath(): string {
	return join(getAgentDir(), "endpoints-state.json");
}

/** 跨进程锁的文件，见 `config-lock.ts`。 */
export function lockPath(): string {
	return join(getAgentDir(), "endpoints.lock");
}

export function loadConfig(): EndpointsConfig {
	const raw = readJson<Partial<EndpointsConfig>>(configPath(), {});
	if (raw.services !== undefined && !Array.isArray(raw.services)) throw new Error(`${configPath()} 里的 services 要是数组`);
	return { services: (raw.services ?? []).filter((item) => item && typeof item === "object").map(normalizeService) };
}

export function saveConfig(config: EndpointsConfig): void {
	writeJson(configPath(), config);
}

export function loadAuth(): AuthFile {
	return dict(readJson<AuthFile>(authPath(), {}));
}

export function saveAuth(auth: AuthFile): void {
	writeJson(authPath(), auth, { secret: true });
}

export function loadCache(): CacheFile {
	try {
		return dict(readJson<CacheFile>(cachePath(), {}));
	} catch {
		// 缓存坏了就当没有，下次刷新会重写。同样不带原型，服务名 constructor 读不到继承的属性。
		return dict({});
	}
}

export function saveCache(cache: CacheFile): void {
	writeJson(cachePath(), cache);
}

/** 读 models.dev 的本地文件，文件损坏时当作没有。格式由 `modelsdev.ts` 检查。 */
export function loadModelsDevFile(): unknown {
	try {
		return readJson<unknown>(modelsDevPath(), undefined);
	} catch {
		return undefined;
	}
}

/** 文件只给插件读，不缩进，减小体积。 */
export function saveModelsDevFile(file: ModelsDevFile, path = modelsDevPath()): void {
	writeJson(path, file, { compact: true });
}

/** 插件自己记下的运行状态，丢了也只会多提示一次。 */
export interface StateFile {
	/** 按服务名记录已经在 pi 里提示过的新版（开关关着时）。 */
	notifiedUpdates: Record<string, NotifiedUpdate[]>;
}

/** 提示过的一个替换，`at` 是提示的时间（毫秒时间戳）。 */
export interface NotifiedUpdate extends Replacement {
	at: number;
}

/**
 * 读状态文件。文件损坏或结构不对时按空处理，只取自有属性，不合规的记录丢掉。
 * 没有 `at` 或 `at` 不是有限数的记录按 0 处理，即已经过了重新提示的间隔。
 */
export function loadState(): StateFile {
	const result = dict<NotifiedUpdate[]>({});
	let raw: unknown;
	try {
		raw = readJson<unknown>(statePath(), {});
	} catch {
		return { notifiedUpdates: result };
	}
	const notified = isRecord(raw) && isRecord(raw.notifiedUpdates) ? raw.notifiedUpdates : {};
	for (const [name, list] of Object.entries(notified)) {
		if (!Array.isArray(list)) continue;
		const valid = list.filter((item): item is NotifiedUpdate => isRecord(item) && typeof item.from === "string" && typeof item.to === "string");
		if (valid.length) result[name] = valid.map(({ from, to, at }) => ({ from, to, at: Number.isFinite(at) ? at : 0 }));
	}
	return { notifiedUpdates: result };
}

export function saveState(state: StateFile): void {
	writeJson(statePath(), state);
}

export type KeySource = "env" | "file";

export interface ResolvedKey {
	key: string;
	source: KeySource;
}

export function resolveKey(service: ServiceConfig, auth: AuthFile): ResolvedKey | undefined {
	const envName = service.apiKeyEnv?.trim();
	if (envName && process.env[envName]) return { key: process.env[envName], source: "env" };
	const stored = auth[service.name]?.apiKey;
	return stored ? { key: stored, source: "file" } : undefined;
}

/**
 * 转换成交给 pi 的 `apiKey` 写法。pi 会把 `$NAME` 当环境变量、开头的 `!` 当命令，
 * 文件里的密钥要转义；来自环境变量的直接写 `${NAME}`，由 pi 在请求时读取。
 */
export function piApiKey(service: ServiceConfig, resolved: ResolvedKey): string {
	if (resolved.source === "env") return `\${${service.apiKeyEnv?.trim()}}`;
	return escapeConfigValue(resolved.key);
}

export function escapeConfigValue(value: string): string {
	const escaped = value.replaceAll("$", "$$$$");
	return escaped.startsWith("!") ? `$${escaped}` : escaped;
}
