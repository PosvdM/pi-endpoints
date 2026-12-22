import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withConfigLock } from "../src/config-lock.ts";
import { Endpoints } from "../src/endpoints.ts";
import { fakePi, useTempAgentDir } from "./helpers.ts";

let temp: ReturnType<typeof useTempAgentDir>;
const lockFile = () => join(temp.dir, "endpoints.lock");
const readConfig = () => JSON.parse(readFileSync(join(temp.dir, "endpoints.json"), "utf8"));
/** 写一个别的进程留下的锁文件，修改时间在 `age` 毫秒前。 */
function foreignLock(age: number, path = lockFile()) {
	writeFileSync(path, "1 other");
	const time = new Date(Date.now() - age);
	utimesSync(path, time, time);
}

beforeEach(() => {
	temp = useTempAgentDir();
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	temp.cleanup();
});

describe("跨进程的配置锁", () => {
	it("几个进程同时修改配置，谁的修改都不丢", { timeout: 60_000 }, async () => {
		new Endpoints(fakePi().pi).saveService({ name: "a", baseUrl: "https://a.test", enabled: [], overrides: {} });
		const module = JSON.stringify(new URL("../src/endpoints.ts", import.meta.url).href);
		// 先各自加载完模块，等 go 文件出现再一起开始。
		const script = (id: number) => `
			import { existsSync, writeFileSync } from "node:fs";
			const { Endpoints } = await import(${module});
			const dir = process.env.PI_CODING_AGENT_DIR;
			const endpoints = new Endpoints({ registerProvider() {}, unregisterProvider() {} });
			writeFileSync(dir + "/ready-${id}", "");
			while (!existsSync(dir + "/go")) await new Promise((resolve) => setTimeout(resolve, 1));
			for (let i = 0; i < 25; i++) endpoints.setEnabled("a", "m-${id}-" + i, true);
		`;
		const workers = [0, 1, 2, 3].map(
			(id) =>
				new Promise<string>((resolve, reject) => {
					const child = spawn(process.execPath, ["--input-type=module", "-e", script(id)], {
						cwd: fileURLToPath(new URL("../", import.meta.url)),
						stdio: ["ignore", "ignore", "pipe"],
					});
					let stderr = "";
					child.stderr.on("data", (chunk) => (stderr += chunk));
					child.on("error", reject);
					child.on("close", (code) => resolve(code === 0 ? "" : stderr));
				}),
		);
		const ready = () => readdirSync(temp.dir).filter((name) => name.startsWith("ready-")).length;
		await vi.waitFor(() => expect(ready()).toBe(4), { timeout: 40_000, interval: 20 });
		writeFileSync(join(temp.dir, "go"), "");
		expect(await Promise.all(workers)).toEqual(["", "", "", ""]);
		expect(new Set(readConfig().services[0].enabled).size).toBe(100);
		expect(existsSync(lockFile())).toBe(false);
	});

	it("崩溃的进程留下的锁过期后清掉，留下的 .break 文件也一样", () => {
		foreignLock(60_000);
		foreignLock(60_000, `${lockFile()}.break`);
		expect(withConfigLock(() => readFileSync(lockFile(), "utf8"))).toContain(`${process.pid} `);
		expect(readdirSync(temp.dir)).toEqual([]);
	});

	it("时钟回拨后，修改时间在将来的锁也算过期", () => {
		foreignLock(-60_000);
		expect(withConfigLock(() => "ok")).toBe("ok");
	});

	it("等不到锁时报错，不修改文件，也不动别的进程的锁", () => {
		const endpoints = new Endpoints(fakePi().pi);
		endpoints.saveService({ name: "a", baseUrl: "https://a.test", enabled: [], overrides: {} });
		foreignLock(0);
		vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(60_000);
		expect(() => endpoints.setEnabled("a", "m", true)).toThrow("另一个 pi 正在修改配置");
		expect(readConfig().services[0].enabled).toEqual([]);
		expect(endpoints.service("a")?.enabled).toEqual([]);
		expect(readFileSync(lockFile(), "utf8")).toBe("1 other");
	});

	it("过期的锁一直清不掉时，到时间也报错，不会一直等", () => {
		foreignLock(60_000);
		// .break 没过期，说明别的进程正在清理。
		foreignLock(0, `${lockFile()}.break`);
		vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(60_000);
		expect(() => withConfigLock(() => {})).toThrow("另一个 pi 正在修改配置");
	});

	it("刷新目录写缓存时也要拿到锁", async () => {
		vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ data: [{ id: "m" }] })));
		const endpoints = new Endpoints(fakePi().pi);
		endpoints.saveService({ name: "a", baseUrl: "https://a.test", enabled: [], overrides: {} });
		endpoints.setKey("a", "k");
		foreignLock(0);
		const now = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(60_000);
		await expect(endpoints.refresh("a")).rejects.toThrow("另一个 pi 正在修改配置");
		expect(existsSync(join(temp.dir, "endpoints-cache.json"))).toBe(false);
		now.mockRestore();
		rmSync(lockFile());
		await endpoints.refresh("a");
		expect(endpoints.catalog("a")?.models).toHaveLength(1);
	});

	it("可以嵌套，出错时也释放", () => {
		expect(() =>
			withConfigLock(() => {
				withConfigLock(() => {});
				expect(statSync(lockFile()).isFile()).toBe(true);
				throw new Error("出错");
			}),
		).toThrow("出错");
		expect(existsSync(lockFile())).toBe(false);
	});
});
