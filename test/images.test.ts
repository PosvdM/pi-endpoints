import type { ImageApi, ImageModel, ImagesContext } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { generateImages, IMAGE_API, sizeForAspectRatio } from "../src/images.ts";

const model: ImageModel<ImageApi> = {
	type: "image",
	id: "codex/gpt-image-2",
	name: "codex/gpt-image-2",
	api: IMAGE_API,
	provider: "relay",
	baseUrl: "https://relay.test/v1",
	input: ["text", "image"],
	output: ["image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

interface Sent {
	url: string;
	headers: Headers;
	body: Record<string, unknown>;
}

/** 假的 fetch：记下请求，返回给定的响应。 */
function fakeFetch(response: () => Response) {
	const sent: Sent[] = [];
	const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
		sent.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
		return response();
	});
	return { fetch: fetch as unknown as typeof globalThis.fetch, sent };
}

const ok = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const text = (value: string): ImagesContext => ({ input: [{ type: "text", text: value }] });

describe("generateImages 的请求", () => {
	it("文字块用换行连起来，图片块作为参考图，带上密钥和请求头", async () => {
		const { fetch, sent } = fakeFetch(ok({ data: [{ b64_json: "AAA" }] }));
		await generateImages(
			model,
			{
				input: [
					{ type: "text", text: "一只猫" },
					{ type: "image", data: "QkJC", mimeType: "image/jpeg" },
					{ type: "text", text: "坐在窗台上" },
				],
			},
			{ fetch, apiKey: "sk-1", headers: { "X-Title": "pi", "X-Drop": null } },
		);
		expect(sent[0].url).toBe("https://relay.test/v1/images/generations");
		expect(sent[0].body).toEqual({
			model: "codex/gpt-image-2",
			prompt: "一只猫\n坐在窗台上",
			response_format: "b64_json",
			images: ["data:image/jpeg;base64,QkJC"],
		});
		expect(sent[0].headers.get("authorization")).toBe("Bearer sk-1");
		expect(sent[0].headers.get("content-type")).toBe("application/json");
		expect(sent[0].headers.get("x-title")).toBe("pi");
		expect(sent[0].headers.has("x-drop")).toBe(false);
	});

	it("请求头里的同名项覆盖默认值，值为 null 时去掉", async () => {
		const { fetch, sent } = fakeFetch(ok({ data: [{ b64_json: "AAA" }] }));
		await generateImages(model, text("x"), { fetch, apiKey: "sk-1", headers: { Authorization: "Bearer other", "Content-Type": null } });
		expect(sent[0].headers.get("authorization")).toBe("Bearer other");
		expect(sent[0].headers.has("content-type")).toBe(false);
	});

	it("没有参考图时不带 images", async () => {
		const { fetch, sent } = fakeFetch(ok({ data: [{ b64_json: "AAA" }] }));
		await generateImages(model, text("x"), { fetch });
		expect(sent[0].body).not.toHaveProperty("images");
		expect(sent[0].headers.has("authorization")).toBe(false);
	});

	it("宽×高放进 size，1K 这类放进 resolution；aspectRatio 只在 size 没给宽×高时换算", async () => {
		const { fetch, sent } = fakeFetch(ok({ data: [{ b64_json: "AAA" }] }));
		await generateImages(model, text("x"), { fetch, size: "1536X1024", aspectRatio: "9:16" } as never);
		await generateImages(model, text("x"), { fetch, size: "2K", aspectRatio: "16:9" } as never);
		await generateImages(model, text("x"), { fetch, aspectRatio: "9:16" } as never);
		await generateImages(model, text("x"), { fetch, aspectRatio: "方形" } as never);
		expect(sent.map(({ body }) => [body.size, body.resolution])).toEqual([
			["1536x1024", undefined],
			["1536x1024", "2K"],
			["1024x1536", undefined],
			[undefined, undefined],
		]);
	});

	it("比例换算成最接近的支持尺寸", () => {
		expect(sizeForAspectRatio("1:1")).toBe("1024x1024");
		expect(sizeForAspectRatio("4:3")).toBe("1536x1024");
		expect(sizeForAspectRatio("16:9")).toBe("1536x1024");
		expect(sizeForAspectRatio("3:4")).toBe("1024x1536");
		expect(sizeForAspectRatio("9:16")).toBe("1024x1536");
		expect(sizeForAspectRatio("6:5")).toBe("1024x1024");
		expect(sizeForAspectRatio("0:1")).toBeUndefined();
		expect(sizeForAspectRatio("wide")).toBeUndefined();
	});

	it("onPayload 返回的请求体替换原来的，onResponse 拿到状态码", async () => {
		const { fetch, sent } = fakeFetch(ok({ data: [{ b64_json: "AAA" }] }));
		const onResponse = vi.fn();
		await generateImages(model, text("x"), { fetch, onPayload: (body) => ({ ...(body as object), quality: "high" }), onResponse });
		expect(sent[0].body.quality).toBe("high");
		expect(onResponse).toHaveBeenCalledWith(expect.objectContaining({ status: 200 }), model);
	});
});

describe("generateImages 的返回", () => {
	it("b64_json 转成图片块，url 转成文字块，text 放在最前面，usage 转成 pi 的用量", async () => {
		const { fetch } = fakeFetch(
			ok({
				text: "这是你要的图",
				data: [{ b64_json: "AAA", mime_type: "image/webp" }, { b64_json: "BBB" }, { url: "https://cdn.test/a.png" }],
				usage: { input_tokens: 10, output_tokens: 20 },
			}),
		);
		const result = await generateImages(model, text("x"), { fetch });
		expect(result).toMatchObject({ api: IMAGE_API, provider: "relay", model: "codex/gpt-image-2", stopReason: "stop" });
		expect(result.output).toEqual([
			{ type: "text", text: "这是你要的图" },
			{ type: "image", data: "AAA", mimeType: "image/webp" },
			{ type: "image", data: "BBB", mimeType: "image/png" },
			{ type: "text", text: "https://cdn.test/a.png" },
		]);
		expect(result.usage).toEqual({ input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
	});

	it("有 total_tokens 时用它，没有 usage 时不带", async () => {
		let result = await generateImages(model, text("x"), { fetch: fakeFetch(ok({ data: [{ b64_json: "A" }], usage: { input_tokens: 1, output_tokens: 2, total_tokens: 9 } })).fetch });
		expect(result.usage?.totalTokens).toBe(9);
		result = await generateImages(model, text("x"), { fetch: fakeFetch(ok({ data: [{ b64_json: "A" }] })).fetch });
		expect(result.usage).toBeUndefined();
	});

	it("HTTP 错误带上服务端的 error.message，不抛出", async () => {
		const { fetch } = fakeFetch(() => new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 }));
		const result = await generateImages(model, text("x"), { fetch });
		expect(result).toMatchObject({ stopReason: "error", errorMessage: "服务端返回 HTTP 404：model not found", output: [] });
	});

	it("错误响应不是 JSON 时带上原文", async () => {
		const { fetch } = fakeFetch(() => new Response("Bad Gateway", { status: 502 }));
		const result = await generateImages(model, text("x"), { fetch });
		expect(result.errorMessage).toBe("服务端返回 HTTP 502：Bad Gateway");
	});

	it("没有返回图片也没有文字时按错误处理", async () => {
		const { fetch } = fakeFetch(ok({ data: [] }));
		const result = await generateImages(model, text("x"), { fetch });
		expect(result).toMatchObject({ stopReason: "error", errorMessage: "服务端没有返回图片" });
	});

	it("HTTP 200 但只带 error 时用它作为原因", async () => {
		const { fetch } = fakeFetch(ok({ error: { message: "quota exceeded" } }));
		const result = await generateImages(model, text("x"), { fetch });
		expect(result).toMatchObject({ stopReason: "error", errorMessage: "quota exceeded" });
		const empty = await generateImages(model, text("x"), { fetch: fakeFetch(ok({ error: { message: "" } })).fetch });
		expect(empty.errorMessage).toBe("服务端没有返回图片");
	});

	it("中止时 stopReason 为 aborted", async () => {
		const controller = new AbortController();
		const fetch = (async () => {
			controller.abort();
			throw new DOMException("This operation was aborted", "AbortError");
		}) as unknown as typeof globalThis.fetch;
		const result = await generateImages(model, text("x"), { fetch, signal: controller.signal });
		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toContain("aborted");
	});

	it("网络错误时 stopReason 为 error", async () => {
		const fetch = (async () => {
			throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
		}) as unknown as typeof globalThis.fetch;
		const result = await generateImages(model, text("x"), { fetch });
		expect(result).toMatchObject({ stopReason: "error", errorMessage: "fetch failed（connect ECONNREFUSED）" });
	});
});
