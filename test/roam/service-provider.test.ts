// 会话进程发出的请求：每个协议的地址、密钥和请求体，以及错误信息里的密钥。

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Model } from "@earendil-works/pi-roam/v1";
import { type AssistantMessage, createModels, type Tool } from "@earendil-works/pi-roam/v1/worker";
import type { CatalogModel } from "../../src/catalog.ts";
import { type BuiltinModel, setBuiltinCatalogSource } from "../../src/builtin.ts";
import { imageModel } from "../../src/images.ts";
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
	return streamed(model, options).result();
}

function streamed(model: Model<string>, options: Record<string, unknown> = {}, tool: Tool = TOOL) {
	const context = { systemPrompt: "Be brief.", messages: [{ role: "user" as const, content: "hi", timestamp: 1 }], tools: [tool] };
	return ownModels(model).streamSimple(model, context, { apiKey: KEY, maxRetries: 0, ...options });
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

const ANTHROPIC_ANSWER = [
	{ event: "message_start", data: { type: "message_start", message: { id: "a1", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 1, output_tokens: 0 } } } },
	{ event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
	{ event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } } },
	{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
	{ event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } } },
	{ event: "message_stop", data: { type: "message_stop" } },
];

describe("图像生成", () => {
	// 模型定义里的地址已经过期，必须用授权时和密钥一起返回的地址。
	function render() {
		const models = createModels();
		const provider = serviceProvider();
		const model = { ...imageModel("codex/gpt-image"), provider: provider.id, baseUrl: "http://127.0.0.1:1" };
		models.setProvider({ ...provider, auth: { apiKey: { name: "API key", resolve: async () => ({ auth: { apiKey: KEY, baseUrl: service.address } }) } } });
		return models.generateImages(model, { input: [{ type: "text", text: "a cat" }, { type: "image", mimeType: "image/png", data: "AQID" }] }, { aspectRatio: "3:2" });
	}

	it("用服务密钥发送提示词、参考图和尺寸，返回图片，文字中隐藏密钥", async () => {
		service.answer = (_request, response) => {
			json(response, 200, { text: `echo ${KEY}`, data: [{ b64_json: "AQID", mime_type: "image/webp" }] });
			return true;
		};
		const result = await render();
		assert.equal(result.stopReason, "stop", result.errorMessage ?? "");
		const request = only();
		assert.equal(request.path, "/v1/images/generations");
		assert.equal(request.headers.authorization, `Bearer ${KEY}`);
		assert.deepEqual(request.json, { model: "codex/gpt-image", prompt: "a cat", images: ["data:image/png;base64,AQID"], size: "1536x1024", response_format: "b64_json" });
		assert.deepEqual(result.output, [{ type: "text", text: "echo [redacted]" }, { type: "image", data: "AQID", mimeType: "image/webp" }]);
	});

	it("拒绝重定向，错误中隐藏密钥", async () => {
		service.answer = (_request, response) => {
			json(response, 307, {}, { location: `${service.address}/redirected` });
			return true;
		};
		assert.match((await render()).errorMessage ?? "", /redirect/);
		assert.equal(service.requests.length, 1);
		service.answer = (_request, response) => {
			json(response, 401, { error: { message: `invalid key: ${KEY}` } });
			return true;
		};
		const result = await render();
		assert.equal(result.stopReason, "error");
		assert.match(result.errorMessage ?? "", /401.*invalid key: \[redacted\]/);
		assert.ok(!JSON.stringify(result).includes(KEY));
	});
});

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

	it("anthropic-messages：用根地址，上下文超过 200K 时追加 1M beta，保留 pi 生成的 beta", async () => {
		service.answer = (_request, response) => {
			sse(response, ANTHROPIC_ANSWER);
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
			sse(response, ANTHROPIC_ANSWER);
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
			const answer = await ask(definition(entry), { maxRetries: 2 });
			assert.equal(answer.stopReason, "error");
			assert.equal(other.requests.length, 0);
			assert.equal(service.requests.length, 1, "不重试");
			assert.match(answer.errorMessage ?? "", /redirects to another address/);
			assert.doesNotMatch(answer.errorMessage ?? "", /connection.?error|127\.0\.0\.1/i);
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

describe("回答里的诊断信息", () => {
	const STRICT = { ...TOOL, parameters: { ...TOOL.parameters, additionalProperties: false }, constrainedSampling: { type: "json_schema", strict: "prefer" } } as unknown as Tool;
	const model = () => ({ ...definition({ id: "claude-opus-5-5", ownedBy: "anthropic" }), compat: { ...BUILTIN.compat, supportsStrictTools: true } }) as unknown as Model<string>;

	/** 第一次请求因严格工具被拒绝，报错里有密钥；pi-ai 去掉严格模式再试，得到 `second`。 */
	const fallback = (key: string, second: (response: Parameters<typeof json>[0]) => void) => {
		service.answer = (_request, response) => {
			if (service.requests.length === 1) json(response, 400, { type: "error", error: { type: "invalid_request_error", message: `Too many strict tools (30) for ${key}` } });
			else second(response);
			return true;
		};
	};

	it("重试成功时，每个事件和最终回答里都没有密钥", async () => {
		fallback(KEY, (response) => sse(response, ANTHROPIC_ANSWER));
		const stream = streamed(model(), {}, STRICT);
		const types: string[] = [];
		for await (const event of stream) {
			types.push(event.type);
			assert.ok(!JSON.stringify(event).includes(KEY), event.type);
		}
		assert.ok(types.includes("text_delta") && types.at(-1) === "done", types.join());
		const answer = await stream.result();
		assert.equal(answer.stopReason, "stop");
		assert.match(JSON.stringify(answer.diagnostics), /Too many strict tools \(30\) for \[redacted\]/);
	});

	for (const key of ["1234", "sk-test-backslash\\", KEY]) {
		it(`重试失败时保留真实错误，密钥 ${key}`, async () => {
			fallback(key, (response) => json(response, 500, { type: "error", error: { type: "api_error", message: `upstream down, key ${key}` } }));
			const answer = await streamed(model(), { apiKey: key }, STRICT).result();
			assert.equal(answer.stopReason, "error");
			assert.match(answer.errorMessage ?? "", /upstream down, key \[redacted\]/);
			assert.match(JSON.stringify(answer.diagnostics), /Too many strict tools \(30\) for \[redacted\]/);
			assert.ok(!JSON.stringify(answer).includes(JSON.stringify(key).slice(1, -1)));
		});
	}
});

it("选长缓存时，Claude 的请求带 1 小时的 ttl，短缓存不带", async () => {
	service.answer = (_request, response) => {
		sse(response, ANTHROPIC_ANSWER);
		return true;
	};
	const model = definition({ id: "claude/claude-opus-5-6", ownedBy: "anthropic" });
	for (const cacheRetention of ["long", "short"]) await ask(model, { cacheRetention });
	const controls = service.requests.map(({ body }) => [...body.matchAll(/"cache_control":(\{[^}]*\})/g)].map(([, control]) => control));
	assert.ok(controls[0]!.length > 0);
	assert.deepEqual([...new Set(controls[0])], ['{"type":"ephemeral","ttl":"1h"}']);
	assert.deepEqual([...new Set(controls[1])], ['{"type":"ephemeral"}']);
});

describe("Claude 的思考档位写在请求顶层", () => {
	const LEVELS = ["low", "medium", "high", "xhigh", "max"];
	const entry = (id: string) => ({ id, ownedBy: "anthropic", reasoningLevels: LEVELS });

	// 5-5 在自带目录里，带 supportsMidConvoEffort；5-6 不在，没有可抄的 compat。
	for (const id of ["claude/claude-opus-5-5", "claude/claude-opus-5-6"]) {
		it(id, async () => {
			service.answer = (_request, response) => {
				sse(response, ANTHROPIC_ANSWER);
				return true;
			};
			for (const reasoning of LEVELS) await ask(definition(entry(id)), { reasoning });
			const bodies = service.requests.map(({ body }) => JSON.parse(body) as Record<string, any>);
			assert.deepEqual(bodies.map((body) => body.output_config?.effort), LEVELS);
			for (const body of bodies) assert.equal(body.thinking.type, "adaptive");
		});
	}

	it("对话中途更换档位时，顶层用这一次的，保留消息里的档位和思考块的处理方式", async () => {
		service.answer = (_request, response) => {
			sse(response, ANTHROPIC_ANSWER);
			return true;
		};
		const model = definition(entry("claude/claude-opus-5-5"));
		const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
		const first = await ownModels(model).streamSimple(model, { messages: [user("hi")] }, { apiKey: KEY, reasoning: "max" }).result();
		const seen: unknown[] = [];
		const onPayload = (payload: unknown) => {
			seen.push((payload as Record<string, any>).output_config.effort);
			return undefined;
		};
		await ownModels(model).streamSimple(model, { messages: [user("hi"), first, user("again")] }, { apiKey: KEY, reasoning: "medium", onPayload }).result();
		const body = JSON.parse(service.requests[1]!.body) as Record<string, any>;
		assert.equal(body.output_config.effort, "medium");
		assert.deepEqual(body.messages.flatMap((message: any) => message.output_config?.effort ?? []), ["max", "medium"]);
		assert.deepEqual(body.thinking.block_binding, { prefix_mismatch_behavior: "drop_block" });
		assert.deepEqual(seen, ["medium"], "调用方的 onPayload 看到改过的请求体");
	});

	it("关闭思考时不发送档位，之前的回答用过档位也一样", async () => {
		service.answer = (_request, response) => {
			sse(response, ANTHROPIC_ANSWER);
			return true;
		};
		const model = definition({ ...entry("claude-opus-5-5"), reasoningLevels: ["none", ...LEVELS] });
		const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
		const first = await ownModels(model).streamSimple(model, { messages: [user("hi")] }, { apiKey: KEY, reasoning: "max" }).result();
		await ownModels(model).streamSimple(model, { messages: [user("hi"), first, user("again")] }, { apiKey: KEY }).result();
		const body = JSON.parse(service.requests[1]!.body) as Record<string, any>;
		assert.deepEqual(body.thinking, { type: "disabled" });
		assert.equal(body.output_config, undefined);
		assert.ok(body.messages.every((message: any) => message.output_config === undefined));
	});

	const budget: readonly (readonly [string, CatalogModel])[] = [
		["自带目录没有收录、也没有 xhigh 和 max 的 Claude", { ...entry("claude-old"), reasoningLevels: ["low", "medium", "high"] }],
		["自带目录标明不用 adaptive thinking 的 Claude", entry("claude-opus-4-5")],
		["标成 claude 的路由组", { ...entry("group/any"), ownedBy: "claude" }],
		["走 Anthropic 协议的其他模型", { id: "kimi-k3", nativeEndpoints: ["/v1/messages"], reasoningLevels: LEVELS }],
	];
	for (const [name, model] of budget) {
		it(`${name}仍发送思考预算`, async () => {
			const { compat: _, ...old } = BUILTIN;
			setBuiltinCatalogSource(() => new Map([["anthropic", [BUILTIN, { ...old, id: "claude-opus-4-5" } as BuiltinModel]]]));
			service.answer = (_request, response) => {
				sse(response, ANTHROPIC_ANSWER);
				return true;
			};
			await ask(definition(model), { reasoning: "high" });
			assert.equal(only().json.thinking.type, "enabled");
		});
	}

	it("不能调节思考的 Claude 不发送思考参数", async () => {
		service.answer = (_request, response) => {
			sse(response, ANTHROPIC_ANSWER);
			return true;
		};
		for (const id of ["claude-opus-5-5-high", "claude-opus-5-6-high"]) await ask(definition({ id, ownedBy: "anthropic", reasoningLevels: [] }));
		for (const { body } of service.requests) {
			const { thinking, output_config: output } = JSON.parse(body) as Record<string, unknown>;
			assert.deepEqual([thinking, output], [undefined, undefined]);
		}
	});
});
