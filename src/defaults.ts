import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./service.ts";

export interface DefaultModel {
	provider: string;
	id: string;
}

/**
 * 用 pi 自己的 SettingsManager 读写全局的 settings.json，它会加锁，并且只合并改动的字段。
 * 不读项目设置：写入只写全局，读也只读全局，页面显示的才是刚写入的值。
 */
function open(): SettingsManager {
	const settings = SettingsManager.create(process.cwd(), getAgentDir(), { projectTrusted: false });
	// 读不了 settings.json 时 SettingsManager 不写文件，只记录错误，这里先拦下来。
	const failure = settings.drainErrors()[0];
	if (failure) throw new Error(`无法读取 ${failure.path ?? "pi 的 settings.json"}：${failure.error.message}`);
	return settings;
}

/**
 * 本插件对 pi 全局设置的读、改、写排成一条队列，一次只做一个。SettingsManager 打开时读一次文件、保存时写回改过的字段，
 * 两次修改同时进行时，后保存的会用自己读到的旧列表覆盖前一次对 enabledModels 的修改。
 */
let queue: Promise<unknown> = Promise.resolve();

function serialized<T>(task: () => Promise<T>): Promise<T> {
	const run = queue.then(task, task);
	queue = run.catch(() => {});
	return run;
}

/** pi 新开会话时用的默认模型，和 /model 里标为 default 的是同一个。 */
export function readDefaultModel(): DefaultModel | undefined {
	let settings: SettingsManager;
	try {
		settings = open();
	} catch {
		return undefined;
	}
	const provider = settings.getDefaultProvider();
	const id = settings.getDefaultModel();
	return provider && id ? { provider, id } : undefined;
}

/** 效果和在 pi 的 /model 里按 Ctrl+S 相同。 */
export function writeDefaultModel(provider: string, id: string): Promise<void> {
	return serialized(() => writeDefaultModelNow(provider, id));
}

async function writeDefaultModelNow(provider: string, id: string): Promise<void> {
	const settings = open();
	// pi 在设置了 Ctrl+P 轮换列表时会把新的默认模型加进去。这里只比对完整的模型名，不展开通配符。
	// 列表不是数组时不动它，照样写入默认模型；数组里不是字符串的项不参与比对。
	const enabledModels = settings.getEnabledModels();
	const reference = `${provider}/${id}`;
	const addToScope =
		Array.isArray(enabledModels) &&
		enabledModels.length > 0 &&
		!enabledModels.some((pattern) => typeof pattern === "string" && pattern.toLowerCase() === reference.toLowerCase());
	settings.setDefaultModelAndProvider(provider, id);
	if (addToScope) settings.setEnabledModels([...enabledModels, reference]);
	await save(settings);
}

/**
 * 删掉 settings.json 里的默认模型，pi 新开会话时改用 Ctrl+P 列表的第一个或 pi 自带的默认模型。
 * 只在当前的默认模型仍是 `expected` 时清除，否则不写文件并返回假：页面显示的可能是已经被“每系最新”或别的 pi 换掉的旧默认。
 * 核对和清除在同一个队列任务里完成。
 */
export function clearDefaultModel(expected: DefaultModel): Promise<boolean> {
	return serialized(() => clearDefaultModelNow(expected));
}

async function clearDefaultModelNow(expected: DefaultModel): Promise<boolean> {
	const settings = open();
	if (settings.getDefaultProvider() !== expected.provider || settings.getDefaultModel() !== expected.id) return false;
	// 类型只允许字符串；写入时值为 undefined 的字段会从 JSON 里去掉。
	settings.setDefaultModelAndProvider(undefined as unknown as string, undefined as unknown as string);
	await save(settings);
	return true;
}

/** 新版从 pi 设置里沿用了旧版的哪些设置，都是新版 id。 */
export interface CarriedSettings {
	/** 沿用了思考档位（`modelThinkingLevels`）。 */
	thinking: string[];
	/** 沿用了压缩阈值（`compaction.modelOverrides`）。 */
	compaction: string[];
	/** 旧版有压缩阈值，但新旧版的上下文窗口不同或无法比较，没有沿用。 */
	windowDiffers: string[];
	/** 应当沿用压缩阈值，但写入失败，或者写完后无法确认。 */
	compactionFailed: string[];
}

/**
 * 把 pi 设置里同一服务商的旧模型换成新模型，`replacements` 是旧 id 到新 id 的对应。
 * 默认模型是旧模型时改成新模型；Ctrl+P 轮换列表里精确等于 `<服务商>/<旧 id>` 的项换成新模型，
 * 新模型已经在列表里时只删掉旧的。列表不是数组时不动它。
 * 新模型没有自己的思考档位、压缩阈值时，分别沿用旧模型的，旧模型的条目保留。压缩阈值按窗口大小设定，
 * 只在旧 id 属于 `sameWindow`（新旧版的上下文窗口相同）时沿用。没有变化时不写文件。
 */
export function replaceModels(
	provider: string,
	replacements: ReadonlyMap<string, string>,
	sameWindow: ReadonlySet<string> = new Set(),
): Promise<CarriedSettings> {
	return serialized(() => replaceModelsNow(provider, replacements, sameWindow));
}

async function replaceModelsNow(
	provider: string,
	replacements: ReadonlyMap<string, string>,
	sameWindow: ReadonlySet<string>,
): Promise<CarriedSettings> {
	if (replacements.size === 0) return { thinking: [], compaction: [], windowDiffers: [], compactionFailed: [] };
	const settings = open();
	let changed = false;
	const defaultId = settings.getDefaultModel();
	const newDefault = settings.getDefaultProvider() === provider && defaultId !== undefined ? replacements.get(defaultId) : undefined;
	if (newDefault !== undefined) {
		settings.setDefaultModelAndProvider(provider, newDefault);
		changed = true;
	}
	const enabledModels = settings.getEnabledModels();
	if (Array.isArray(enabledModels)) {
		const references = new Map([...replacements].map(([from, to]) => [`${provider}/${from}`, `${provider}/${to}`]));
		const next: string[] = [];
		let replaced = false;
		for (const pattern of enabledModels) {
			const to = typeof pattern === "string" ? references.get(pattern) : undefined;
			if (to === undefined) {
				next.push(pattern);
				continue;
			}
			replaced = true;
			if (!next.includes(to) && !enabledModels.includes(to)) next.push(to);
		}
		if (replaced) {
			settings.setEnabledModels(next);
			changed = true;
		}
	}
	const levels = { ...record(settings.getGlobalSettings().modelThinkingLevels) };
	const thinking: string[] = [];
	for (const [from, to] of replacements) {
		const level = levels[`${provider}/${from}`];
		if (typeof level !== "string" || levels[`${provider}/${to}`] !== undefined) continue;
		settings.setModelThinkingLevel(provider, to, level as Parameters<SettingsManager["setModelThinkingLevel"]>[2]);
		levels[`${provider}/${to}`] = level;
		thinking.push(to);
		changed = true;
	}
	const { entries, windowDiffers } = pickCompaction(settings, provider, replacements, sameWindow);
	if (changed) await save(settings);
	const compaction = await writeCompaction(provider, entries);
	const compactionFailed = [...entries.keys()].filter((to) => !compaction.includes(to));
	return { thinking, compaction, windowDiffers, compactionFailed };
}

const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

const compactionOverrides = (settings: SettingsManager) => record(record(settings.getGlobalSettings().compaction).modelOverrides);

/** 选出要沿用的压缩阈值，键是新 id；`windowDiffers` 是因为窗口不同或无法比较而不沿用的新 id。 */
function pickCompaction(settings: SettingsManager, provider: string, replacements: ReadonlyMap<string, string>, sameWindow: ReadonlySet<string>) {
	const current = compactionOverrides(settings);
	const entries = new Map<string, Record<string, unknown>>();
	const differs = new Set<string>();
	for (const [from, to] of replacements) {
		const entry = current[`${provider}/${from}`];
		if (!isRecord(entry) || current[`${provider}/${to}`] !== undefined || entries.has(to)) continue;
		if (sameWindow.has(from)) entries.set(to, entry);
		else differs.add(to);
	}
	return { entries, windowDiffers: [...differs].filter((to) => !entries.has(to)) };
}

/**
 * 写入压缩阈值，返回确认写进文件的新 id。pi 没有写 `compaction.modelOverrides` 的公开方法，这里用 SettingsManager 的私有成员
 * `globalSettings`、`markModified()` 和 `save()`，做法和它的 `setCompactionEnabled()` 相同，照样加锁、只合并改动的字段。
 * 写完重新读文件核对。pi 改了这些成员、写入或核对失败时返回空数组，不抛错，不影响已经保存的其他设置。
 * 出处：pi 1.3 和 1.11 的 `dist/core/settings-manager.js`。
 */
async function writeCompaction(provider: string, entries: ReadonlyMap<string, Record<string, unknown>>): Promise<string[]> {
	if (entries.size === 0) return [];
	try {
		const settings = open();
		const internals = settings as unknown as {
			globalSettings: { compaction: { modelOverrides: Record<string, unknown> } };
			markModified(field: string, nestedKey: string): void;
			save(): void;
		};
		for (const [to, entry] of entries) internals.globalSettings.compaction.modelOverrides[`${provider}/${to}`] ??= structuredClone(entry);
		internals.markModified("compaction", "modelOverrides");
		internals.save();
		await save(settings);
		const written = compactionOverrides(open());
		return [...entries.keys()].filter((to) => written[`${provider}/${to}`] !== undefined);
	} catch {
		return [];
	}
}

async function save(settings: SettingsManager): Promise<void> {
	await settings.flush();
	const errors = settings.drainErrors();
	if (errors.length) throw new Error(`无法写入 pi 的设置：${errors.map((error) => error.error.message).join("；")}`);
}
