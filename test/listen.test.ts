import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { listenOnRandomPort } from "../src/web/listen.ts";

it("分到浏览器禁止访问的端口时换一个", async () => {
	const server = createServer();
	const listen = vi.spyOn(server, "listen");
	vi.spyOn(server, "address").mockReturnValueOnce({ address: "127.0.0.1", family: "IPv4", port: 6667 });
	const port = await listenOnRandomPort(server);
	expect(listen).toHaveBeenCalledTimes(2);
	expect(port).toBe((server.address() as AddressInfo).port);
	expect(server.listening).toBe(true);
	await new Promise((resolve) => server.close(resolve));
});
