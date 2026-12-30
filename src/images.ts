import type { AssistantImages, ImageApi, ImageModel, ImagesContext, ImagesOptions, ImagesOutputContent, Usage } from "@earendil-works/pi-ai";

/** 图像模型在 pi 里的协议名，服务商的 `images` 按它找到 `generateImages()`。 */
export const IMAGE_API = "pi-endpoints-images";

/** pi 和 Roam 共用的图像模型定义。两边分别补上请求地址和服务商信息。 */
export function imageModel(id: string) {
	return {
		type: "image" as const,
		id,
		name: id,
		api: IMAGE_API,
		input: ["text", "image"] as ("text" | "image")[],
		output: ["image"] as ("text" | "image")[],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

/** `aspectRatio` 换算成的尺寸，GPT Image 支持这三种。 */
const SIZES = [
	{ size: "1024x1024", ratio: 1 },
	{ size: "1024x1536", ratio: 2 / 3 },
	{ size: "1536x1024", ratio: 3 / 2 },
];

const PIXEL_SIZE = /^\d+x\d+$/i;

/** pi 1.5 起 `ImagesOptions` 才有 `size` 和 `aspectRatio`，按可选字段读取，旧版 pi 不传。 */
type Options = ImagesOptions & { size?: string; aspectRatio?: string };

/**
 * 按 OpenAI 的图像接口出图：`POST {baseUrl}/images/generations`，`baseUrl` 是服务根地址加 `/v1`。
 * 文字块用换行连起来作为 `prompt`；图片块作为参考图放进 `images`（data URL），这是 Magpie 的扩展字段，
 * OpenAI 标准接口的参考图走 `/v1/images/edits`。密钥和请求头由 pi 在请求时放进 `options`。
 * 出错时不抛出，返回 `stopReason: "error"`（signal 已中止时为 `"aborted"`）和 `errorMessage`。
 */
export async function generateImages(model: ImageModel<ImageApi>, context: ImagesContext, options?: Options): Promise<AssistantImages> {
	const result: AssistantImages = { api: model.api, provider: model.provider, model: model.id, output: [], stopReason: "stop", timestamp: Date.now() };
	try {
		let body: unknown = requestBody(model.id, context, options);
		const replaced = await options?.onPayload?.(body, model);
		if (replaced !== undefined) body = replaced;
		const response = await (options?.fetch ?? fetch)(`${model.baseUrl.replace(/\/+$/, "")}/images/generations`, {
			method: "POST",
			headers: requestHeaders(options),
			body: JSON.stringify(body),
			signal: options?.signal,
		});
		await options?.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers) }, model);
		const text = await response.text();
		const data = parseJson(text);
		if (!response.ok) {
			const detail = errorMessageOf(data) ?? text.trim().slice(0, 500);
			throw new Error(`服务端返回 HTTP ${response.status}${detail ? `：${detail}` : ""}`);
		}
		result.output = outputOf(data);
		// 有的中转站出错时也回 200，原因在 error 里。
		if (!result.output.length) throw new Error(errorMessageOf(data) ?? "服务端没有返回图片");
		const usage = usageOf(data);
		if (usage) result.usage = usage;
	} catch (error) {
		result.stopReason = options?.signal?.aborted ? "aborted" : "error";
		result.errorMessage = describe(error);
	}
	return result;
}

function requestBody(id: string, context: ImagesContext, options?: Options): Record<string, unknown> {
	const prompt = context.input.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	const images = context.input.flatMap((block) => (block.type === "image" ? [`data:${block.mimeType};base64,${block.data}`] : []));
	const body: Record<string, unknown> = { model: id, prompt, response_format: "b64_json" };
	if (images.length) body.images = images;
	const size = options?.size?.trim();
	// 宽×高放进 size；1K、2K 这类写法放进 Magpie 请求体的 resolution。
	if (size && PIXEL_SIZE.test(size)) body.size = size.toLowerCase();
	else if (size) body.resolution = size;
	// 比例一律换算成像素尺寸。比例写在 size 里虽然能和 Magpie 的 resolution 并存，但 Magpie 会把它原样发给
	// gpt-image-1 这类只认像素尺寸的上游，请求会失败；代价是 Magpie 收到像素尺寸时不采用 resolution。
	if (body.size === undefined && options?.aspectRatio) {
		const nearest = sizeForAspectRatio(options.aspectRatio);
		if (nearest) body.size = nearest;
	}
	return body;
}

/** 把 `16:9` 这类比例换算成最接近的支持尺寸，按比例的对数差比较；认不出时返回 undefined。 */
export function sizeForAspectRatio(aspectRatio: string): string | undefined {
	const match = /^\s*(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)\s*$/i.exec(aspectRatio);
	if (!match) return undefined;
	const ratio = Number(match[1]) / Number(match[2]);
	if (!Number.isFinite(ratio) || ratio <= 0) return undefined;
	const distance = (value: number) => Math.abs(Math.log(ratio / value));
	return SIZES.reduce((best, item) => (distance(item.ratio) < distance(best.ratio) ? item : best)).size;
}

/** 错误原因；Node 的 fetch 把连接失败、DNS 错误这类具体原因放在 cause 里。 */
function describe(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const cause = (error as Error & { cause?: unknown }).cause;
	return cause instanceof Error ? `${error.message}（${cause.message}）` : error.message;
}

/** 默认的 `content-type` 和 `authorization`，再合并 `options.headers`；值为 null 的项去掉同名请求头。 */
function requestHeaders(options?: ImagesOptions): Headers {
	const headers = new Headers({ "content-type": "application/json" });
	if (options?.apiKey) headers.set("authorization", `Bearer ${options.apiKey}`);
	for (const [key, value] of Object.entries(options?.headers ?? {})) {
		if (value === null) headers.delete(key);
		else headers.set(key, value);
	}
	return headers;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** 响应里的错误原因：字符串 `error` 或 `error.message`，空字符串按没有处理。 */
function errorMessageOf(data: unknown): string | undefined {
	if (!isRecord(data)) return undefined;
	const error = data.error;
	const message = typeof error === "string" ? error : isRecord(error) && typeof error.message === "string" ? error.message : undefined;
	return message?.trim() || undefined;
}

/** `data[].b64_json` 转成图片块，`data[].url` 转成文字块；顶层有 `text` 时放在最前面。 */
function outputOf(data: unknown): ImagesOutputContent[] {
	if (!isRecord(data)) return [];
	const output: ImagesOutputContent[] = [];
	if (typeof data.text === "string" && data.text) output.push({ type: "text", text: data.text });
	for (const item of Array.isArray(data.data) ? data.data : []) {
		if (!isRecord(item)) continue;
		if (typeof item.b64_json === "string" && item.b64_json) {
			output.push({ type: "image", data: item.b64_json, mimeType: typeof item.mime_type === "string" && item.mime_type ? item.mime_type : "image/png" });
		} else if (typeof item.url === "string" && item.url) {
			output.push({ type: "text", text: item.url });
		}
	}
	return output;
}

/** OpenAI 图像接口的 `usage`（`input_tokens`、`output_tokens`、`total_tokens`）转成 pi 的用量。模型价格都按 0 计。 */
function usageOf(data: unknown): Usage | undefined {
	if (!isRecord(data) || !isRecord(data.usage)) return undefined;
	const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
	const input = count(data.usage.input_tokens);
	const output = count(data.usage.output_tokens);
	const total = typeof data.usage.total_tokens === "number" ? count(data.usage.total_tokens) : input + output;
	return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: total, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}
