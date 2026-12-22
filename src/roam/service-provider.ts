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
import { baseUrlFor } from "../service.ts";
import { PROVIDER_NAME, PROVIDER_TYPE } from "./contract.ts";
import { guardedFetch, redactKey } from "./request-guard.ts";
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
				const guarded = { ...withBetas(options, [...betas]), fetch: guardedFetch(root, options?.fetch ?? fetch) } as O;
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
		// 模型和密钥都由 Roam 按会话给出。
		getModels: () => [],
		stream: (model, context, options) => send(model, options as StreamOptions | undefined, (streams, sent, sentOptions) => streams.stream(sent, context, sentOptions)),
		streamSimple: (model, context, options) => send(model, options, (streams, sent, sentOptions) => streams.streamSimple(sent, context, sentOptions)),
	};
}

/** 错误信息会留在会话记录里，服务端可能在里面回显密钥，转发前去掉。 */
async function* redacted(events: AsyncIterable<AssistantMessageEvent>, key: string): AsyncGenerator<AssistantMessageEvent> {
	for await (const event of events) yield event.type === "error" ? { ...event, error: cleaned(event.error, key) } : event;
}

function cleaned(message: AssistantMessage, key: string): AssistantMessage {
	const { errorMessage, diagnostics } = message;
	return {
		...message,
		...(errorMessage === undefined ? {} : { errorMessage: redactKey(errorMessage, key) }),
		...(diagnostics === undefined ? {} : { diagnostics: JSON.parse(redactKey(JSON.stringify(diagnostics), key)) as typeof diagnostics }),
	};
}
