// 本地假服务：返回可替换的模型目录，记下收到的每个请求。

import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Received {
	readonly method: string;
	readonly path: string;
	readonly headers: IncomingHttpHeaders;
	readonly body: string;
}

export interface FakeService {
	readonly address: string;
	readonly requests: Received[];
	/** `GET /v1/models` 返回的模型。 */
	models: Record<string, unknown>[];
	/** 设置后代替默认的回答。返回 false 时仍用默认的。 */
	answer: ((request: Received, response: ServerResponse) => boolean) | undefined;
	close(): Promise<void>;
}

export async function fakeService(models: Record<string, unknown>[] = []): Promise<FakeService> {
	const requests: Received[] = [];
	const server: Server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const received = { method: request.method ?? "", path: request.url ?? "", headers: request.headers, body: Buffer.concat(chunks).toString("utf8") };
			requests.push(received);
			if (service.answer?.(received, response)) return;
			if (received.path.startsWith("/v1/models")) return json(response, 200, { object: "list", data: service.models });
			json(response, 404, { error: { message: "not found" } });
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const service: FakeService = {
		address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		requests,
		models,
		answer: undefined,
		close: () =>
			new Promise((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
	return service;
}

export function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
	response.writeHead(status, { "content-type": "application/json", ...headers });
	response.end(JSON.stringify(body));
}

/** 按 SSE 发送事件，`event` 有值时写出事件名。 */
export function sse(response: ServerResponse, events: readonly { readonly event?: string; readonly data: unknown }[]): void {
	response.writeHead(200, { "content-type": "text/event-stream" });
	for (const { event, data } of events) {
		response.write(`${event === undefined ? "" : `event: ${event}\n`}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
	}
	response.end();
}
