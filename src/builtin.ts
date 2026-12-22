import type { Api, Model } from "@earendil-works/pi-ai";

export type BuiltinModel = Model<Api>;

/** 模型原厂，用来决定 compat 和价格从 pi 自带目录的哪个服务商抄。 */
export type Vendor = "anthropic" | "openai" | "google" | "xai";

/**
 * 这些服务商转卖别家的模型，或者是订阅套餐，参数和原厂不一定一致，按名字匹配时不用它们。
 * openai-codex 是订阅版，只在抄 compat 时单独使用。
 */
const RESELLERS = new Set([
	"kimi-coding",
	"zai-coding-cn",
	"google-ai-ultra",
	"amazon-bedrock",
	"azure",
	"cloudflare-ai-gateway",
	"cloudflare-workers-ai",
	"github-copilot",
	"google-vertex",
	"huggingface",
	"openai-codex",
	"opencode",
	"opencode-go",
	"openrouter",
	"radius",
	"together",
	"vercel-ai-gateway",
	"fireworks",
	"baseten",
	"nvidia",
	"groq",
	"cerebras",
]);

/** 名字里有 token-plan 或 coding-plan 的都是订阅套餐，自带目录增加新的地区或版本时不用改名单。 */
const PLAN = /(^|-)(token|coding)-plan(-|$)/;

const isReseller = (provider: string): boolean => RESELLERS.has(provider) || PLAN.test(provider);

/** pi 自带目录，按服务商分组。 */
export type BuiltinCatalog = Map<string, BuiltinModel[]>;

let source: () => BuiltinCatalog = () => new Map();
let byProvider: BuiltinCatalog | undefined;

/** 设置从哪里读 pi 自带目录，第一次查找时读取。pi 扩展在 `host-pi.ts` 里设置，Roam 插件在加载完目录后设置。 */
export function setBuiltinCatalogSource(read: () => BuiltinCatalog): void {
	source = read;
	byProvider = undefined;
}

function catalog(): BuiltinCatalog {
	byProvider ??= source();
	return byProvider;
}

/** 查找时会用到这个服务商的目录：模型原厂、其他直营服务商，以及只用来抄 compat 的 openai-codex。 */
export function usesBuiltinProvider(provider: string): boolean {
	return provider === "openai-codex" || !isReseller(provider);
}

/** 测试用：换掉 pi 自带目录。 */
export function setBuiltinCatalogForTest(models: Record<string, BuiltinModel[]> | undefined): void {
	byProvider = models ? new Map(Object.entries(models)) : undefined;
}

export function builtinProviderIds(): string[] {
	return [...catalog().keys()];
}

/**
 * 模型名里明确写着 claude、gemini、grok 时以名字为准：one-api 类中转站常把经 OpenAI 兼容渠道
 * 提供的 Claude 也标成 `owned_by: openai`。其余情况先看 owned_by，再看名字。
 */
export function vendorOf(id: string, ownedBy?: string): Vendor | undefined {
	const name = id.toLowerCase();
	if (name.includes("claude")) return "anthropic";
	if (name.includes("gemini") || name.includes("gemma")) return "google";
	if (name.includes("grok")) return "xai";
	switch (ownedBy?.toLowerCase()) {
		case "anthropic":
		case "claude":
			return "anthropic";
		case "openai":
		case "codex":
			return "openai";
		case "google":
		case "gemini":
			return "google";
		case "xai":
		case "grok":
			return "xai";
	}
	if (name.includes("gpt") || /(^|\/)o\d/.test(name) || name.includes("codex")) return "openai";
	return undefined;
}

const LEVEL_SUFFIX = /-(minimal|low|medium|high|xhigh|max)$/;
const DATE_SUFFIX = /-(20\d{6}|\d{4}-\d{2}-\d{2})$/;
const VARIANT_SUFFIX = /-(reversed|thinking|preview|latest)$/;
const FREE_SUFFIX = /-free$/;

/**
 * 按顺序给出用来查 pi 自带目录的 id：原样、去掉 `codex/` 这类前缀，
 * 再依次去掉免费、档位、日期和变体后缀。
 */
export function candidateIds(id: string): string[] {
	const result: string[] = [];
	const add = (value: string) => {
		if (value && !result.includes(value)) result.push(value);
	};
	add(id);
	let current = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
	add(current);
	for (let changed = true; changed; ) {
		changed = false;
		for (const pattern of [FREE_SUFFIX, LEVEL_SUFFIX, DATE_SUFFIX, VARIANT_SUFFIX]) {
			const next = current.replace(pattern, "");
			if (next !== current) {
				current = next;
				add(current);
				changed = true;
			}
		}
	}
	return result;
}

/** 名称带 `-free` 后缀的免费模型，后面还可以有档位等其他后缀。参数和去掉后缀的同名模型一样，价格不一样。 */
export function isFreeModel(id: string): boolean {
	return candidateIds(id).some((candidate) => FREE_SUFFIX.test(candidate));
}

function findIn(provider: string, ids: string[]): BuiltinModel | undefined {
	const models = catalog().get(provider);
	if (!models) return undefined;
	for (const id of ids) {
		const match = models.find((model) => model.id === id);
		if (match) return match;
	}
	return undefined;
}

/** 按名字在 pi 自带目录里找参数。先找原厂，再找其他直营服务商。 */
export function findBuiltin(id: string, vendor?: Vendor): BuiltinModel | undefined {
	const ids = candidateIds(id);
	if (vendor) {
		const match = findIn(vendor, ids);
		if (match) return match;
	}
	for (const provider of catalog().keys()) {
		if (provider === vendor || isReseller(provider)) continue;
		const match = findIn(provider, ids);
		if (match) return match;
	}
	return undefined;
}

/** 在指定服务商里找，用于抄 compat 和价格。 */
export function findBuiltinIn(provider: string, id: string): BuiltinModel | undefined {
	return findIn(provider, candidateIds(id));
}
