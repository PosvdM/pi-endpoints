// 会话进程发出的请求：每个协议的地址、密钥和请求体，以及错误信息里的密钥。

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Model } from "@earendil-works/pi-roam/v1";
import { type AssistantMessage, createModels, type Tool } from "@earendil-works/pi-roam/v1/worker";
import type { CatalogModel } from "../../src/catalog.ts";
import { type BuiltinModel, setBuiltinCatalogSource } from "../../src/builtin.ts";
import { resolveService } from "../../src/resolve.ts";
import { definitionOf, serviceConfig, type ServiceModel } from "../../src/roam/service-models.ts";
import { serviceProvider } from "../../src/roam/service-provider.ts";
import { type FakeService, fakeService, json, type Received, sse } from "./fake-service.ts";

const KEY = "sk-test-0123456789";

/** pi-ai 自带目录里的条目。它的 compat 让 pi-ai 自己也生成 beta。 */
const BUILTIN = {
	id: "claude-opus-5-5",
	name: "Claude Opus 5.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
	contextWindow: 1000000,
	maxTokens: 128000,
	compat: { forceAdaptiveThinking: true, supportsMidConvoEffort: true },
} as BuiltinModel;

let service: FakeService;
beforeEach(async () => {
	setBuiltinCatalogSource(() => new Map([["anthropic", [BUILTIN]]]));
	service = await fakeService();
});
afterEach(() => service.close());

/** 目录里的一个模型，按正式流程解析成交给会话进程的定义。 */
function definition(entry: CatalogModel): Model<string> {
	const catalog = { fetchedAt: 1, codex: false, baseUrl: service.address, models: [entry] };
	const [resolved] = resolveService(serviceConfig({ address: service.address, enabled: [entry.id] }), catalog);
	return definitionOf(resolved!, service.address) as unknown as ServiceModel;
}

const TOOL: Tool = { name: "add", description: "Adds", parameters: { type: "object", properties: { a: { type: "number" } }, required: ["a"] } };

function ask(model: Model<string>, options: Record<string, unknown> = {}): Promise<AssistantMessage> {
	const context = { systemPrompt: "Be brief.", messages: [{ role: "user" as const, content: "hi", timestamp: 1 }], tools: [TOOL] };
	return ownModels(model).streamSimple(model, context, { apiKey: KEY, maxRetries: 0, ...options }).result();
}

/** 像会话进程那样经过 `Models` 发请求。 */
function ownModels(model: Model<string>) {
	const models = createModels();
	const provider = serviceProvider();
	models.setProvider({ ...provider, auth: { apiKey: { name: "API key", resolve: async () => ({ auth: { apiKey: KEY, baseUrl: service.address } }) } }, getModels: () => [model] });
	return models;
}

/** 唯一一个请求。 */
function only(): Received & { readonly json: Record<string, any> } {
	assert.equal(service.requests.length, 1);
	const [request] = service.requests;
	return { ...request!, json: JSON.parse(request!.body) as Record<string, any> };
}

describe("每个协议的请求", () => {
	it("openai-responses：地址加 /v1，思考档位照目录发送", async () => {
		service.answer = (_request, response) => {
			sse(response, [
				{ data: { type: "response.created", response: { id: "r1" } } },
				{ data: { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m1", role: "assistant", content: [] } } },
				{ data: { type: "response.content_part.added", output_index: 0, item_id: "m1", content_index: 0, part: { type: "output_text", text: "" } } },
				{ data: { type: "response.output_text.delta", output_index: 0, item_id: "m1", content_index: 0, delta: "hello" } },
				{ data: { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "hello" }] } } },
				{ data: { type: "response.completed", response: { id: "r1", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } } },
			]);
			return true;
		};
		const answer = await ask(definition({ id: "gpt-6.1-sol", ownedBy: "openai", reasoningLevels: ["low", "high"] }), { reasoning: "high" });
		assert.equal(answer.errorMessage, undefined);
		assert.deepEqual(answer.content.map((block) => block.type === "text" && block.text), ["hello"]);
		const request = only();
		assert.equal(request.path, "/v1/responses");
		assert.equal(request.headers.authorization, `Bearer ${KEY}`);
		assert.equal(request.json.model, "gpt-6.1-sol");
		assert.equal(request.json.reasoning.effort, "high");
		assert.equal(request.json.tools[0].name, "add");
	});

	it("openai-completions：地址加 /v1", async () => {
		service.answer = (_request, response) => {
			sse(response, [
				{ data: { id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: "hello" } }] } },
				{ data: { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } },
				{ data: "[DONE]" },
			]);
			return true;
		};
		const answer = await ask(definition({ id: "some-model" }));
		assert.equal(answer.errorMessage, undefined);
		const request = only();
		assert.equal(request.path, "/v1/chat/completions");
		assert.equal(request.headers.authorization, `Bearer ${KEY}`);
		assert.equal(request.json.model, "some-model");
	});

	const anthropicAnswer = [
		{ event: "message_start", data: { type: "message_start", message: { id: "a1", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 1, output_tokens: 0 } } } },
		{ event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
		{ event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } } },
		{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
		{ event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } } },
		{ event: "message_stop", data: { type: "message_stop" } },
	];

	it("anthropic-messages：用根地址，上下文超过 200K 时追加 1M beta，保留 pi 生成的 beta", async () => {
		service.answer = (_request, response) => {
			sse(response, anthropicAnswer);
			return true;
		};
		const answer = await ask(definition({ id: "claude/claude-opus-5-5", ownedBy: "anthropic", contextWindow: 1000000 }), { sessionId: "s1", reasoning: "high" });
		assert.equal(answer.errorMessage, undefined);
		const request = only();
		assert.equal(request.path.split("?")[0], "/v1/messages");
		assert.equal(request.headers["x-api-key"], KEY);
		assert.equal(request.headers["x-session-affinity"], "s1");
		const betas = String(request.headers["anthropic-beta"]).split(",");
		assert.ok(betas.includes("context-1m-2025-08-07"));
		assert.ok(betas.length > 1, `pi 自己的 beta 还在：${betas.join()}`);
		assert.equal(request.json.betas, undefined);
	});

	it("anthropic-messages：上下文不超过 200K 或不是 Claude 时不加 1M beta", async () => {
		service.answer = (_request, response) => {
			sse(response, anthropicAnswer);
			return true;
		};
		await ask(definition({ id: "claude-opus-5-5", contextWindow: 200000 }));
		await ask(definition({ id: "kimi-k3", nativeEndpoints: ["/v1/messages"], contextWindow: 1000000 }));
		assert.equal(service.requests.length, 2);
		for (const { headers } of service.requests) assert.doesNotMatch(String(headers["anthropic-beta"]), /context-1m/);
	});

	it("google-generative-ai：地址加 /v1beta", async () => {
		service.answer = (_request, response) => {
			sse(response, [{ data: { candidates: [{ content: { role: "model", parts: [{ text: "hello" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } } }]);
			return true;
		};
		const answer = await ask(definition({ id: "gemini-4-neon", ownedBy: "google" }));
		assert.equal(answer.errorMessage, undefined);
		const request = only();
		assert.match(request.path, /^\/v1beta\/models\/gemini-4-neon:streamGenerateContent/);
		assert.equal(request.headers["x-goog-api-key"], KEY);
	});
});

const PROTOCOLS: readonly CatalogModel[] = [
	{ id: "gpt-6.1-sol", ownedBy: "openai" },
	{ id: "some-model" },
	{ id: "claude-opus-5-5", ownedBy: "anthropic" },
	{ id: "gemini-4-neon", ownedBy: "google" },
];

for (const entry of PROTOCOLS) {
	it(`${entry.id}：服务端在错误里回显的密钥不进会话记录`, async () => {
		service.answer = (_request, response) => {
			json(response, 400, { error: { message: `bad key ${KEY}`, type: "invalid_request_error" } });
			return true;
		};
		const answer = await ask(definition(entry));
		assert.equal(answer.stopReason, "error");
		assert.match(answer.errorMessage ?? "", /\[redacted\]/);
		assert.ok(!JSON.stringify(answer).includes(KEY));
	});

	it(`${entry.id}：跳转到其他主机时不发送密钥`, async () => {
		const other = await fakeService();
		try {
			service.answer = (request, response) => {
				response.writeHead(307, { location: `${other.address}${request.path}` });
				response.end();
				return true;
			};
			const answer = await ask(definition(entry));
			assert.equal(answer.stopReason, "error");
			assert.equal(other.requests.length, 0);
		} finally {
			await other.close();
		}
	});
}

it("密钥附带的地址优先于模型定义里的旧地址", async () => {
	const stale = { ...definition({ id: "some-model" }), baseUrl: "https://old.example.com" };
	service.answer = (_request, response) => {
		sse(response, [{ data: { id: "c1", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] } }, { data: "[DONE]" }]);
		return true;
	};
	const answer = await ask(stale);
	assert.equal(answer.errorMessage, undefined);
	assert.equal(only().path, "/v1/chat/completions");
});
