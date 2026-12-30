// 会话进程里发请求的代码：按模型的协议交给 pi-ai 的实现，只向服务地址发送，追加 Anthropic beta。

import type { Api, Model, Provider } from "@earendil-works/pi-roam/v1";
import {
	anthropicMessagesApi,
	type AssistantMessage,
	type AssistantMessageEvent,
	googleGenerativeAIApi,
	lazyStream,
	mistralConversationsApi,
	openAICompletionsApi,
	openAIResponsesApi,
	type ProviderStreams,
	type StreamOptions,
} from "@earendil-works/pi-roam/v1/worker";
import { withBetas } from "../betas.ts";
import { generateImages, IMAGE_API } from "../images.ts";
import { baseUrlFor } from "../service.ts";
import { PROVIDER_NAME, PROVIDER_TYPE } from "./contract.ts";
import { guardedFetch, OutsideAddress, redactKey } from "./request-guard.ts";
import type { ServiceModel } from "./service-models.ts";

/** 每个协议的请求实现，第一次请求时才加载。 */
const FACTORIES: Readonly<Record<string, () => ProviderStreams>> = {
	"openai-responses": openAIResponsesApi,
	"openai-completions": openAICompletionsApi,
	"anthropic-messages": anthropicMessagesApi,
	"google-generative-ai": googleGenerativeAIApi,
	"mistral-conversations": mistralConversationsApi,
};

/**
 * 服务的请求代码。`model.baseUrl` 是和密钥一起取得的服务根地址，在这里按协议拼接。
 * `fetch` 供测试代替全局的 `fetch`。
 */
export function serviceProvider(fetch?: typeof globalThis.fetch): Provider {
	const made = new Map<string, ProviderStreams>();
	const streamsOf = (api: Api): ProviderStreams => {
		let streams = made.get(api);
		if (streams === undefined) {
			const factory = Object.hasOwn(FACTORIES, api) ? FACTORIES[api] : undefined;
			if (factory === undefined) throw new Error(`pi-endpoints: no request code for the API ${api}`);
			streams = factory();
			made.set(api, streams);
		}
		return streams;
	};
	const send = <O extends StreamOptions>(
		model: Model<Api>,
		options: O | undefined,
		run: (streams: ProviderStreams, model: Model<Api>, options: O) => AsyncIterable<AssistantMessageEvent>,
	) =>
		lazyStream(
			model,
			async () => {
				const { betas = [], baseUrl: root, ...rest } = model as ServiceModel;
				const sent = { ...rest, baseUrl: baseUrlFor(root, model.api) };
				const adjusted = withBetas(model.api === "anthropic-messages" ? withTopLevelEffort(options) : options, [...betas]);
				const guarded = { ...adjusted, fetch: answeringRedirects(guardedFetch(root, options?.fetch ?? fetch)) } as O;
				return redacted(run(streamsOf(model.api), sent, guarded), options?.apiKey ?? "");
			},
			undefined,
			options?.signal,
		);
	return {
		id: PROVIDER_TYPE,
		name: PROVIDER_NAME,
		auth: { apiKey: { name: "API key", resolve: async () => undefined } },
		chatApis: Object.keys(FACTORIES),
		imageApis: [IMAGE_API],
		generateImages: async (model, context, options) => {
			const root = model.baseUrl;
			const sent = { ...model, baseUrl: baseUrlFor(root, model.api) };
			const result = await generateImages(sent, context, {
				...options,
				fetch: answeringRedirects(guardedFetch(root, options?.fetch ?? fetch)),
			});
			const key = options?.apiKey ?? "";
			if (result.errorMessage !== undefined) result.errorMessage = redactKey(result.errorMessage, key);
			// 有些服务返回文字或图片链接，和错误消息一样会留在会话里。
			for (const block of result.output) if (block.type === "text") block.text = redactKey(block.text, key);
			return result;
		},
		// 模型和密钥都由 Roam 按会话给出。
		getModels: () => [],
		stream: (model, context, options) => send(model, options as StreamOptions | undefined, (streams, sent, sentOptions) => streams.stream(sent, context, sentOptions)),
		streamSimple: (model, context, options) => send(model, options, (streams, sent, sentOptions) => streams.streamSimple(sent, context, sentOptions)),
	};
}

type EffortCarrier = { readonly output_config?: { readonly effort?: string } };

/**
 * 把请求顶层的 `output_config.effort` 改成本次所选的档位，再交给调用方原有的 `onPayload`。模型带 `supportsMidConvoEffort` 时，
 * pi-ai 把顶层固定写成 `low`，所选档位只写在最后一条消息里，只读顶层的服务（如 Magpie）会一直按 `low` 运行。
 * 请求没有指定档位、模型又不能关闭思考时，pi-ai 在消息里写 `high`，顶层也随之为 `high`。关闭思考时消息里没有档位，请求体不变。
 * 不能改为关闭这个标志：pi-ai 靠它发送 `block_binding`，没有时，思考块和前文对不上的请求可能被 API 以 400 拒绝。
 */
function withTopLevelEffort(options: StreamOptions | undefined): StreamOptions {
	return {
		...options,
		onPayload: async (payload, model) => {
			const params = payload as EffortCarrier & { readonly messages?: readonly EffortCarrier[] };
			const effort = params.messages?.at(-1)?.output_config?.effort;
			const next = effort === undefined ? params : { ...params, output_config: { ...params.output_config, effort } };
			return (await options?.onPayload?.(next, model)) ?? next;
		},
	};
}

/**
 * 把被拒绝的跳转变成 HTTP 400 的回答。直接抛错时，SDK 会包装成 “Connection error.”，pi-ai 和会话都把它当作临时故障反复重试。
 * 会话记录能被没有“配置”权限的人看到，所以文字里不写对方的地址。
 */
function answeringRedirects(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
	return async (input, init) => {
		try {
			return await fetch(input, init);
		} catch (error) {
			if (!(error instanceof OutsideAddress)) throw error;
			const message = "The service redirects to another address. Requests are only sent to the address set for this service.";
			return Response.json({ type: "error", error: { type: "redirect_refused", message } }, { status: 400 });
		}
	};
}

/** 错误信息会留在会话记录里，服务端可能在里面回显密钥，转发前去掉。回答成功时，`diagnostics` 里也可能有之前失败的那次请求的报错。 */
async function* redacted(events: AsyncIterable<AssistantMessageEvent>, key: string): AsyncGenerator<AssistantMessageEvent> {
	const cleaned = cleaner(key);
	for await (const event of events) {
		if (event.type === "error") yield { ...event, error: cleaned(event.error) };
		else if (event.type === "done") yield { ...event, message: cleaned(event.message) };
		else {
			const partial = cleaned(event.partial);
			yield partial === event.partial ? event : { ...event, partial };
		}
	}
}

/**
 * 去掉消息的 `errorMessage` 和 `diagnostics` 里的密钥，两项都没有时原样返回。同一次回答的每个事件带的是同一份 `diagnostics`，
 * 只处理一次。
 */
function cleaner(key: string): (message: AssistantMessage) => AssistantMessage {
	let last: { readonly from: AssistantMessage["diagnostics"]; readonly to: AssistantMessage["diagnostics"] } | undefined;
	return (message) => {
		const { errorMessage, diagnostics } = message;
		if (errorMessage === undefined && diagnostics === undefined) return message;
		if (diagnostics !== undefined && last?.from !== diagnostics) last = { from: diagnostics, to: withoutKeyIn(diagnostics, key) };
		return {
			...message,
			...(errorMessage === undefined ? {} : { errorMessage: redactKey(errorMessage, key) }),
			...(diagnostics === undefined ? {} : { diagnostics: last?.to }),
		};
	};
}

/** 逐个替换 `value` 里的字符串，结构不变。 */
function withoutKeyIn<T>(value: T, key: string): T {
	if (typeof value === "string") return redactKey(value, key) as T;
	if (Array.isArray(value)) return value.map((item) => withoutKeyIn(item, key)) as T;
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, withoutKeyIn(item, key)])) as T;
}
