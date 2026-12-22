// 限制请求只能发到服务地址下，以及从错误信息里去掉密钥。服务端和会话进程都用。

/** 请求要发到服务地址以外时抛出。`origin` 是对方要求跳转到的来源，不含路径和参数。 */
export class OutsideAddress extends Error {
	readonly origin: string;

	constructor(origin: string) {
		super(`Requests are only sent to the service's address; refused ${origin}`);
		this.name = "OutsideAddress";
		this.origin = origin;
	}
}

/** `url` 是否在服务根地址 `root` 下：同一来源，路径在根地址的路径下。 */
export function isUnder(url: URL, root: string): boolean {
	const base = new URL(root);
	const prefix = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
	return url.origin === base.origin && url.pathname.startsWith(prefix);
}

/**
 * 只向 `root` 下发请求的 `fetch`。不跟随跳转：跨来源跳转时 `fetch` 只去掉 `Authorization`，
 * Anthropic 和 Google 协议放密钥的 `x-api-key`、`x-goog-api-key` 会原样发给对方。
 */
export function guardedFetch(root: string, base?: typeof globalThis.fetch): typeof globalThis.fetch {
	return async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (!isUnder(url, root)) throw new OutsideAddress(url.origin);
		const response = await (base ?? globalThis.fetch)(input, { ...init, redirect: "manual" });
		const location = response.headers.get("location");
		if (response.status < 300 || response.status >= 400 || location === null) return response;
		await response.body?.cancel();
		throw new OutsideAddress(URL.canParse(location, url) ? new URL(location, url).origin : "another address");
	};
}

/** 密钥能不能放进请求头：不含控制字符和 Latin-1 以外的字符。不能发送的值会被 `fetch` 原样写进错误信息。 */
export function isSendable(key: string): boolean {
	return [...key].every((char) => char >= " " && char <= "\u00ff" && char !== "\u007f");
}

const REDACTED = "[redacted]";

/** 短于这个长度的密钥（如本地服务的 `1234`）只在独立出现时去掉，否则会改坏正常的单词和数字。 */
const SHORTEST_KEY = 6;

/** pi-ai 截断过长的服务端原文时加的标记。 */
const TRUNCATED = /\.\.\. \[truncated \d+ chars\]/;

/** 去掉 `text` 里的密钥，包括 URL 编码和 JSON 转义的写法，以及在末尾或截断处只剩前半段的。 */
export function redactKey(text: string, key: string): string {
	if (key === "") return text;
	// 长的写法先替换：转义后的写法可能包含原样的密钥，先换原样的会留下多余的反斜杠。
	const forms = [...new Set([JSON.stringify(key).slice(1, -1), encodeURIComponent(key), key])].sort((a, b) => b.length - a.length);
	let clean = text;
	for (const form of forms) {
		if (key.length < SHORTEST_KEY) {
			clean = clean.replace(new RegExp(`(?<!\\w)${form.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?!\\w)`, "g"), REDACTED);
			continue;
		}
		clean = clean.replaceAll(form, REDACTED);
		const cut = clean.search(TRUNCATED);
		const end = cut === -1 ? clean.length : cut;
		for (let length = Math.min(form.length - 1, end); length >= SHORTEST_KEY; length--) {
			if (!clean.startsWith(form.slice(0, length), end - length)) continue;
			clean = clean.slice(0, end - length) + REDACTED + clean.slice(end);
			break;
		}
	}
	return clean;
}
