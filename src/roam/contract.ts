// 插件的契约：服务这一种模型提供商，以及它在设置页上显示的数据。所有端都会导入，只放数据声明。

import { arr, bool, editor, EpochMs, type IdOf, MessageSchema, method, nul, num, obj, opt, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { AttemptId } from "@earendil-works/pi-roam/v1/auth";
import { ModelId, ModelProvider, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { messages } from "./messages.ts";
import { endpointsPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

/** 服务在模型提供商接口里的类型。pi-ai 没有同名的服务商。 */
export const PROVIDER_TYPE = "pi-endpoints" as ProviderTypeId;

/** 所有能看到这个服务的人都会看到的提供商名，不含地址。 */
export const PROVIDER_NAME = "pi-endpoints";

/** 用户填写的服务地址，由 `parseRoot()` 检查和规范化。 */
export const ServiceAddress = str({ min: 1, max: 2000 });

/** “每系最新”的一个替换。 */
export const Replacement = obj({ from: str(), to: str() });

/** 设置页列表里的一个模型，包括没有启用的。 */
export const CatalogRow = obj({
	model: ModelId,
	name: str(),
	enabled: bool(),
	/** 默认不显示：服务端标为隐藏、图片生成模型，或者 models.dev 标为非对话模型。 */
	hidden: bool(),
	/** 已启用，但服务端目录里没有。 */
	missing: bool(),
	/** models.dev 标的非对话类型，如 `embedding`。没有这一项时可以对话。 */
	notChat: opt(str()),
	api: str(),
	contextWindow: num(),
	maxTokens: num(),
	images: bool(),
	levels: arr(str()),
	cost: obj({ input: num(), output: num() }),
	/** 上下文或最大输出用了默认值，可能和实际不符。 */
	estimated: bool(),
});
export type CatalogRow = Static<typeof CatalogRow>;

/** 最近一次刷新失败的原因。`message` 不含地址；`details` 是跳转的目标、服务端返回的原文或网络错误，已去掉密钥。 */
export const RefreshProblem = obj({ message: MessageSchema, details: str(), at: EpochMs });
export type RefreshProblem = Static<typeof RefreshProblem>;

export const ImageModelChange = obj({ model: str(), enabled: bool() });

/** 有“配置”权限的人看到的设置。 */
export const ServiceSettings = obj({
	address: str(),
	imageModels: arr(str()),
	latestPerFamily: bool(),
	/** 可以做的“每系最新”替换。开关打开时是等待执行的，关闭时只用于提示。 */
	pending: arr(Replacement),
	/** 最近一次替换。 */
	switched: union([nul(), obj({ at: EpochMs, replacements: arr(Replacement) })]),
	/** 没有 models.dev 数据，最近一次下载也失败了，算不出替换。 */
	modelsDevFailed: bool(),
	problem: union([nul(), RefreshProblem]),
});
export type ServiceSettings = Static<typeof ServiceSettings>;

/**
 * 一个 API 服务。接口的成员（`info`、`models`、`authorize` 等）由 `ModelProvider` 声明，这里加上设置页要用的成员，
 * 都在“配置”权限下，默认只有 Admin 有。
 */
export const ServiceKind = endpointsPlugin.thing("service", {
	implements: ModelProvider,
	version: 2,
	make: { atLeast: editor, for: "people" },
	state: { settings: ServiceSettings, catalog: arr(CatalogRow) },
	methods: {
		/**
		 * 开始填写密钥。密钥和 `address`（不传时为当前地址）绑定，之后只能用于这个地址：
		 * 当前地址的交给 `signInAgain`，新地址的交给 `setAddress`。
		 */
		startSignIn: method(obj({ address: opt(ServiceAddress) }), AttemptId),
		/** 同时更换地址和密钥，旧密钥删除。 */
		setAddress: method(obj({ address: ServiceAddress, attempt: AttemptId })),
		setEnabled: method(obj({ model: ModelId, enabled: bool() })),
		setImageModel: method(ImageModelChange),
		setLatestPerFamily: method(obj({ on: bool() })),
		/** 立即执行 `settings.pending` 里的替换，不改开关。 */
		applyLatest: method(),
	},
	ticks: {
		configure: {
			label: messages.message("tickConfigure"),
			for: "people",
			gives: ["settings", "catalog", "startSignIn", "setAddress", "setEnabled", "setImageModel", "setLatestPerFamily", "applyLatest"],
		},
	},
	input: obj({ address: ServiceAddress, attempt: AttemptId, latestPerFamily: bool() }),
});

export type ServiceId = IdOf<typeof ServiceKind>;
export const ServiceId = str<ServiceId>();
