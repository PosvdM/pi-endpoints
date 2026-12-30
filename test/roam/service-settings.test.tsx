// 设置页：模型列表的筛选、搜索和开关，“每系最新”，刷新失败的提示，以及中文界面。

import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { allow, BACKGROUND_CONTEXT as context, constant, PluginError, type ThingId } from "@earendil-works/pi-roam/v1";
import { type ModelId, type ModelInfo, ModelProviderPromptCache } from "@earendil-works/pi-roam/v1/providers";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type PageStandIns, pageStandIns, standIn, standInValue } from "@earendil-works/pi-roam/v1/testing/page";
import { Settings } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { type CatalogRow, ServiceKind, type ServiceSettings } from "../../src/roam/contract.ts";
import { groupedRows, shownRows } from "../../src/roam/model-list.tsx";
import { messages } from "../../src/roam/messages.ts";
import web from "../../src/roam/web.tsx";

const pi = ids.workspace("pi");
const thing = ids.thing("s1", ServiceKind);

const row = (model: string, extra: Partial<CatalogRow> = {}): CatalogRow => ({
	model: model as ModelId,
	name: model,
	enabled: false,
	hidden: false,
	missing: false,
	api: "openai-responses",
	contextWindow: 400000,
	maxTokens: 128000,
	images: false,
	levels: ["low", "high"],
	cost: { input: 0, output: 0 },
	estimated: false,
	...extra,
});

const ROWS = [
	row("claude-opus-5-5", { api: "anthropic-messages" }),
	row("gpt-6.1-sol", { enabled: true }),
	row("gpt-6.2-sol", { name: "GPT 6.2 Sol" }),
	row("gpt-image-2", { hidden: true }),
	row("text-vector-9", { hidden: true, notChat: "embedding" }),
];

/** 刷新失败时服务端抛出的错误。 */
const refusal = (key: "changedMeanwhile" | "refreshNetwork") => new PluginError("posvdm.endpoints.refresh-failed", key, { message: messages.message(key) });

const SETTINGS: ServiceSettings = { address: "https://example.com", imageModels: [], latestPerFamily: false, pending: [], switched: null, modelsDevFailed: false, problem: null };

let page: PageStandIns | undefined;
afterEach(async () => {
	await page?.close(context);
	page = undefined;
});

async function open(settings: ServiceSettings, ticks: ("read" | "manage" | "configure")[] = ["read", "manage", "configure"], language = "en", refresh?: (shown: { value: ServiceSettings; set(next: ServiceSettings): void }) => never) {
	const catalog = standInValue<CatalogRow[]>(ROWS);
	const shown = standInValue<ServiceSettings>(settings);
	const models = standInValue<{ rows: ModelInfo[]; moreAfter: boolean }>({ rows: [], moreAfter: false });
	page = await pageStandIns(
		{
			tree: { workspace: pi, kind: ids.kind("pi.things.pi"), name: "Root", things: [{ thing, kind: ServiceKind.name, name: "Relay", ticks }] },
			serve: [
				standIn(ServiceKind, ({ self, answer }) => ({
					info: standInValue({ providerType: "pi-endpoints", providerName: "pi-endpoints", method: "api_key", status: "signedIn", catalog: { kind: "listed" } } as never).watch(self),
					models: models.watch(self) as never,
					modelsRefreshedAt: standInValue({ kind: "never" } as never).watch(self),
					promptCache: standInValue({ retention: "short", warm: true } as never).watch(self),
					authorize: (args, ctx) => answer("authorize", args, ctx),
					signInAgain: (args, ctx) => answer("signInAgain", args, ctx),
					refreshModels: async (args, ctx) => (refresh === undefined ? answer("refreshModels", args, ctx) : refresh(shown)),
					setPromptCache: (args, ctx) => answer("setPromptCache", args, ctx),
					settings: () => shown.watch(self),
					catalog: () => catalog.watch(self),
					startSignIn: (args, ctx) => answer("startSignIn", args, ctx),
					setAddress: (args, ctx) => answer("setAddress", args, ctx),
					setEnabled: async ({ model, enabled }) => {
						catalog.set(catalog.value.map((each) => (each.model === model ? { ...each, enabled } : each)));
						return null;
					},
					setImageModel: async ({ model, enabled }) => {
						if (model === "busy") throw refusal("changedMeanwhile");
						const ids = shown.value.imageModels;
						shown.set({ ...shown.value, imageModels: enabled ? [...ids, model] : ids.filter((id) => id !== model) });
						return null;
					},
					setLatestPerFamily: async ({ on }) => {
						shown.set({ ...shown.value, latestPerFamily: on });
						return null;
					},
					applyLatest: async () => null,
				})),
				{
					serve: (host) =>
						host.serve(
							ModelProviderPromptCache,
							(_params, _principal, _admitted, self) => ({
								tiers: standInValue([{ retention: "short" as const, seconds: 300 }, { retention: "long" as const, seconds: 3600 }]).watch(self),
							}),
							{ admit: () => constant(allow({})) } as never,
						),
				},
			],
			builtIns: ["things", "transcript", "mentions", "auth", "providers", "preferences", "translations"],
			facets: [{ name: "posvdm.endpoints", facet: web }],
			address: "/",
		},
		context,
	);
	if (language !== "en") page.behavior.setLanguage(language);
	page.render(<Settings target={{ kind: "thing", workspace: pi, thing: thing as ThingId }} />);
	return page;
}

const switchOf = (model: string) => document.querySelector<HTMLElement>(`[data-endpoints-model="${model}"]`);

it("列出没有启用的模型，隐藏的默认不显示，可以搜索和启用", async () => {
	const { user, screen } = await open(SETTINGS);
	await waitFor(() => assert.ok(switchOf("gpt-6.2-sol") !== null));
	assert.ok(switchOf("gpt-image-2") === null);
	assert.ok(screen.queryByText(/1 of 5 enabled/) !== null);
	await user.type(screen.getByRole("searchbox"), "6.2 sol");
	await waitFor(() => assert.ok(switchOf("gpt-6.1-sol") === null));
	await user.click(switchOf("gpt-6.2-sol")!);
	await waitFor(() => assert.ok(screen.queryByText(/2 of 5 enabled/) !== null));
	assert.deepEqual(page!.errors, []);
});

it("开关旁列出可以更换的新版，失败时显示原因和服务端原文", async () => {
	const { screen } = await open({
		...SETTINGS,
		pending: [{ from: "gpt-6.1-sol", to: "gpt-6.2-sol" }],
		problem: { message: { namespace: "posvdm.endpoints", key: "refreshHttp", params: [503] }, details: "upstream down", at: 1 as never },
	});
	await waitFor(() => assert.ok(screen.queryByText(/gpt-6\.1-sol → gpt-6\.2-sol/) !== null));
	assert.ok(screen.queryByText(/HTTP 503/) !== null);
	assert.ok(screen.queryByText("upstream down") !== null);
	assert.deepEqual(page!.errors, []);
});

it("界面语言是中文时显示中文", async () => {
	const { screen } = await open(SETTINGS, undefined, "zh-Hans");
	await waitFor(() => assert.ok(screen.queryByText("每个系列只保留最新版") !== null));
	assert.ok(screen.queryByText(/已启用 1 个，共 5 个/) !== null);
	assert.deepEqual(page!.errors, []);
});

it("手动添加和删除图像模型，提交失败时保留输入", async () => {
	const { user, screen } = await open(SETTINGS, undefined, "zh-Hans");
	const field = await screen.findByPlaceholderText<HTMLInputElement>("codex/gpt-image");
	const add = screen.getByRole<HTMLButtonElement>("button", { name: "添加" });
	assert.ok(add.disabled);
	await user.type(field, "busy{Enter}");
	await screen.findByText(/地址或密钥刚刚被修改/);
	assert.equal(field.value, "busy");
	await user.clear(field);
	await user.type(field, " codex/gpt-image ");
	await user.click(add);
	const remove = await screen.findByRole("button", { name: "删除 codex/gpt-image" });
	await waitFor(() => assert.equal(field.value, ""));
	await user.type(field, "codex/gpt-image");
	assert.ok(add.disabled);
	await user.click(remove);
	await waitFor(() => assert.ok(!add.disabled));
	assert.ok(screen.queryByText("codex/gpt-image") === null);
	assert.deepEqual(page!.errors, []);
});

it("模型有缓存时长时显示缓存设置", async () => {
	const { screen } = await open(SETTINGS);
	await waitFor(() => assert.ok(document.querySelector("[data-providers-cache-retention]") !== null));
	assert.ok(screen.queryByText(/5 minutes/) !== null);
	assert.ok(document.querySelector("[data-providers-keep-warm]") !== null);
	assert.deepEqual(page!.errors, []);
});

it("刷新失败但没有记下原因时，显示这次的错误", async () => {
	const { user, screen } = await open(SETTINGS, undefined, "en", () => {
		throw refusal("changedMeanwhile");
	});
	await user.click(await screen.findByText("Refresh models"));
	await waitFor(() => assert.ok(screen.queryByText(/changed meanwhile/) !== null));
});

it("记下了原因时只显示一次，恢复后不再显示", async () => {
	let settings: { value: ServiceSettings; set(next: ServiceSettings): void } | undefined;
	const { user, screen } = await open(SETTINGS, undefined, "en", (shown) => {
		settings = shown;
		shown.set({ ...shown.value, problem: { message: messages.message("refreshNetwork"), details: "", at: 1 as never } });
		throw refusal("refreshNetwork");
	});
	await user.click(await screen.findByText("Refresh models"));
	await waitFor(() => assert.equal(screen.queryAllByText(/couldn't be reached/).length, 1));
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(screen.queryAllByText(/couldn't be reached/).length, 1);
	settings!.set({ ...settings!.value, problem: null });
	await waitFor(() => assert.equal(screen.queryAllByText(/couldn't be reached/).length, 0));
});

it("手动刷新的错误被后来的另一种错误替换后，不再出现", async () => {
	let settings: { value: ServiceSettings; set(next: ServiceSettings): void } | undefined;
	const { user, screen } = await open(SETTINGS, undefined, "en", (shown) => {
		settings = shown;
		shown.set({ ...shown.value, problem: { message: messages.message("refreshNetwork"), details: "", at: 1 as never } });
		throw refusal("refreshNetwork");
	});
	const shown = (text: RegExp) => screen.queryAllByText(text).length;
	await user.click(await screen.findByText("Refresh models"));
	await waitFor(() => assert.equal(shown(/couldn't be reached/), 1));
	await new Promise((resolve) => setTimeout(resolve, 100));
	settings!.set({ ...settings!.value, problem: { message: messages.message("refreshHttp", 503), details: "", at: 2 as never } });
	await waitFor(() => assert.equal(shown(/HTTP 503/), 1));
	assert.equal(shown(/couldn't be reached/), 0);
	settings!.set({ ...settings!.value, problem: null });
	await waitFor(() => assert.equal(shown(/HTTP 503/), 0));
	assert.equal(shown(/couldn't be reached/), 0);
	// 再次点击后的同一种错误照常显示。
	await user.click(await screen.findByText("Refresh models"));
	await waitFor(() => assert.equal(shown(/couldn't be reached/), 1));
});

it("models.dev 下载失败时，在打开的“每系最新”下说明没有更换的原因", async () => {
	const failed = () => document.querySelector("[data-endpoints-models-dev]");
	await open({ ...SETTINGS, latestPerFamily: true, modelsDevFailed: true });
	await waitFor(() => assert.match(failed()?.textContent ?? "", /models\.dev/));
	await page!.close(context);
	await open({ ...SETTINGS, modelsDevFailed: true });
	await waitFor(() => assert.ok(document.querySelector("[data-endpoints-latest]") !== null));
	assert.ok(failed() === null, "开关关闭时不显示");
});

for (const [language, heading] of [["en", "Other"], ["zh-Hans", "其他"]] as const) {
	it(`看不出前缀的模型归到“${heading}”组`, async () => {
		ROWS.push(row("4-mini"));
		try {
			const { screen } = await open(SETTINGS, undefined, language);
			await waitFor(() => assert.ok(screen.queryByText(heading) !== null));
			if (language === "en") assert.ok(screen.queryByText("其他") === null);
		} finally {
			ROWS.pop();
		}
	});
}

it("没有配置权限时不显示地址、开关和未启用的模型", async () => {
	const { screen } = await open(SETTINGS, ["read"]);
	await waitFor(() => assert.ok(document.querySelector("[data-endpoints-settings]") !== null));
	assert.ok(switchOf("gpt-6.1-sol") === null);
	assert.ok(document.querySelector("[data-endpoints-images]") === null);
	assert.ok(screen.queryByText("https://example.com") === null);
	assert.deepEqual(page!.errors, []);
});

it("筛选和分组", () => {
	const names = (rows: readonly CatalogRow[]) => rows.map(({ model }) => model);
	assert.deepEqual(names(shownRows(ROWS, "all", "")), ["claude-opus-5-5", "gpt-6.1-sol", "gpt-6.2-sol"]);
	assert.deepEqual(names(shownRows(ROWS, "enabled", "")), ["gpt-6.1-sol"]);
	assert.equal(shownRows(ROWS, "hidden", "").length, 5);
	assert.deepEqual(names(shownRows([row("gpt-image-2", { hidden: true, enabled: true })], "all", "")), ["gpt-image-2"]);
	assert.deepEqual(groupedRows(shownRows(ROWS, "all", "")).map(({ prefix, rows }) => [prefix, names(rows)]), [
		["gpt", ["gpt-6.2-sol", "gpt-6.1-sol"]],
		["claude", ["claude-opus-5-5"]],
	]);
});
