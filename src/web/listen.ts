import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/** Fetch 标准禁止访问的端口（https://fetch.spec.whatwg.org/#port-blocking），只列出 1024 以上的：系统不会随机分配更小的端口。 */
const BLOCKED_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
const MAX_ATTEMPTS = 20;

/** 在 127.0.0.1 的随机端口监听，返回端口。分到浏览器和 `fetch` 拒绝访问的端口时换一个。 */
export async function listenOnRandomPort(server: Server): Promise<number> {
	for (let attempt = 1; ; attempt++) {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", reject);
				resolve();
			});
		});
		const { port } = server.address() as AddressInfo;
		if (!BLOCKED_PORTS.has(port)) return port;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		if (attempt === MAX_ATTEMPTS) throw new Error("没有找到浏览器可以访问的端口");
	}
}
