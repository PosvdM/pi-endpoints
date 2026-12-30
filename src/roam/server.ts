// 服务端：服务这一种模型提供商、填写密钥的流程和模型定义。

import { type Caller, defineFacet, type JsonValue, type PersonId } from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import { DEFAULT_PROMPT_CACHE, type ModelId, type ModelProviderInfo, PromptCache } from "@earendil-works/pi-roam/v1/providers";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { type CredentialFlow, CredentialFlows, CredentialSignIns, saveSignInCredential } from "@earendil-works/pi-roam/v1/server/auth";
import { ModelDefinitions, setPromptCache } from "@earendil-works/pi-roam/v1/server/providers";
import { imageModel } from "../images.ts";
import { parseRoot } from "../service.ts";
import { CatalogValue, ImageModelsValue, type KeyCredential, keyToStore, refused, ServiceAccount, serveServiceAccount, SettingsValue } from "./account.ts";
import { PROVIDER_NAME, PROVIDER_TYPE, type ServiceId, ServiceKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { serveModelData } from "./model-data.ts";
import { endpointsPlugin } from "./plugin.ts";

const FLOW = flowOf(ServiceKind);
const API_KEY = "api_key";

const PromptCacheValue = endpointsPlugin.thingValue(ServiceKind, "prompt-cache", {
	version: 1,
	schema: PromptCache,
	empty: DEFAULT_PROMPT_CACHE,
});

/** 填写密钥：只问密钥。`target` 是 `startSignIn` 绑定的地址，跟着密钥一起交出，保存时核对。 */
const keyFlow: CredentialFlow = {
	flow: FLOW,
	methods: [{ method: API_KEY, label: messages.message("apiKey") }],
	failures: "own",
	run: async (interaction, { target }) => {
		// 流程拿不到用户的界面语言，问题原样显示。
		const key = await interaction.prompt({ type: "secret", message: "API key / API 密钥" });
		const credential: KeyCredential = { type: "api_key", key, ...(typeof target === "string" ? { address: target } : {}) };
		return credential as JsonValue;
	},
};

/** 只有人能填写密钥。 */
function personOf(by: { readonly kind: string; readonly person?: PersonId }): PersonId {
	if (by.kind !== "person" || by.person === undefined) throw refused("noAttempt");
	return by.person;
}

function rootOf(address: string): string {
	const root = parseRoot(address);
	if (root === undefined) throw refused("addressInvalid");
	return root;
}

export default defineFacet((host, self) => {
	serveModelData(host);
	serveServiceAccount(host);
	thingServer(host, ServiceKind, {
		policy: { restrict: {} },
		values: [SettingsValue, CatalogValue, ImageModelsValue, PromptCacheValue],
		implement: ({ thing, caller, self }) => {
			const account = self.get(ServiceAccount, { service: thing });
			const promptCache = PromptCacheValue.at(self, thing);
			return {
				info: self.derive(
					[account.signedIn, account.listed],
					([signedIn, catalog]): ModelProviderInfo => ({
						providerType: PROVIDER_TYPE,
						providerName: PROVIDER_NAME,
						method: "api_key",
						status: signedIn ? "signedIn" : "signInAgain",
						catalog,
					}),
				),
				models: self.list("models", account.models).value,
				modelsRefreshedAt: self.derive([account.refreshedAt], ([at]) => at),
				refreshModels: (_args, ctx) => account.refresh({}, ctx),
				promptCache: promptCache.value,
				setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
				authorize: (_args, ctx) => account.authorize({}, ctx),
				signInAgain: ({ attempt }, ctx) => account.signIn({ person: personOf(caller as Caller & { person?: PersonId }), attempt }, ctx),
				settings: () => self.derive([account.settings], ([settings]) => settings),
				catalog: () => self.derive([account.catalog], ([rows]) => rows),
				startSignIn: async ({ address }, ctx) => {
					const person = personOf(caller as Caller & { person?: PersonId });
					const root = address === undefined ? account.settings.value.address : rootOf(address);
					const { admittedOrigin } = ctx;
					return (await ctx.get(CredentialSignIns, { person })).start(
						{ flow: FLOW, method: API_KEY, thing, target: { key: root, value: root }, ...(admittedOrigin === undefined ? {} : { browserOrigin: admittedOrigin }) },
						ctx,
					);
				},
				setAddress: ({ address, attempt }, ctx) =>
					account.signIn({ person: personOf(caller as Caller & { person?: PersonId }), attempt, address: rootOf(address) }, ctx),
				setEnabled: (args, ctx) => account.setEnabled(args, ctx),
				setImageModel: (args, ctx) => account.setImageModel(args, ctx),
				setLatestPerFamily: (args, ctx) => account.setLatestPerFamily(args, ctx),
				applyLatest: (ctx) => account.applyLatest({}, ctx),
			};
		},
		making: async ({ thing, input, by }, ctx) => {
			const person = personOf(by);
			const address = rootOf(input.address);
			const { token } = await saveSignInCredential(
				{ person, attempt: input.attempt, flow: FLOW, thing, binding: "unbound" },
				(credential) => ({ value: keyToStore(credential), metadata: null }),
				ctx,
			);
			await SettingsValue.start(thing, { address, token, enabled: [], latestPerFamily: input.latestPerFamily, switched: null }, ctx);
		},
	});
	self.contribute(CredentialFlows, [keyFlow]);
	self.contribute(ModelDefinitions, [
		{
			kind: ServiceKind.name,
			typed: async (provider, ctx) => {
				const account = await ctx.get(ServiceAccount, { service: provider as string as ServiceId });
				return account.settings.value.imageModels.map((id) => {
					const { type, name, input, output } = imageModel(id);
					return { model: id as ModelId, type, name, input, output };
				});
			},
			definition: async (provider, model, ctx) => {
				// Roam 只对这一种类的 thing 调用它。
				const account = await ctx.get(ServiceAccount, { service: provider as string as ServiceId });
				return ((await account.definition({ model }, ctx)) ?? undefined) as JsonValue | undefined;
			},
		},
	]);
});
