// 设置页：模型列表的筛选、搜索和开关，“每系最新”，刷新失败的提示，以及中文界面。

import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context, type ThingId } from "@earendil-works/pi-roam/v1";
import type { ModelId, ModelInfo } from "@earendil-works/pi-roam/v1/providers";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type PageStandIns, pageStandIns, standIn, standInValue } from "@earendil-works/pi-roam/v1/testing/page";
import { Settings } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { type CatalogRow, ServiceKind, type ServiceSettings } from "../../src/roam/contract.ts";
import { groupedRows, shownRows } from "../../src/roam/model-list.tsx";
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

const SETTINGS: ServiceSettings = { address: "https://example.com", latestPerFamily: false, pending: [], switched: null, problem: null };

let page: PageStandIns | undefined;
afterEach(async () => {
	await page?.close(context);
	page = undefined;
});

async function open(settings: ServiceSettings, ticks: ("read" | "manage" | "configure")[] = ["read", "manage", "configure"], language = "en") {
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
					refreshModels: (args, ctx) => answer("refreshModels", args, ctx),
					setPromptCache: (args, ctx) => answer("setPromptCache", args, ctx),
					settings: () => shown.watch(self),
					catalog: () => catalog.watch(self),
					startSignIn: (args, ctx) => answer("startSignIn", args, ctx),
					setAddress: (args, ctx) => answer("setAddress", args, ctx),
					setEnabled: async ({ model, enabled }) => {
						catalog.set(catalog.value.map((each) => (each.model === model ? { ...each, enabled } : each)));
						return null;
					},
					setLatestPerFamily: async ({ on }) => {
						shown.set({ ...shown.value, latestPerFamily: on });
						return null;
					},
					applyLatest: async () => null,
				})),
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

it("没有配置权限时不显示地址、开关和未启用的模型", async () => {
	const { screen } = await open(SETTINGS, ["read"]);
	await waitFor(() => assert.ok(document.querySelector("[data-endpoints-settings]") !== null));
	assert.ok(switchOf("gpt-6.1-sol") === null);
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
