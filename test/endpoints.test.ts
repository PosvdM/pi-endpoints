import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { escapeConfigValue, loadCache, normalizeRoot } from "../src/config.ts";
import { Endpoints, validateName } from "../src/endpoints.ts";
import { MODELS_DEV_URL, setModelsDevForTest } from "../src/modelsdev.ts";
import { fakePi, useTempAgentDir } from "./helpers.ts";

let temp: ReturnType<typeof useTempAgentDir>;

beforeEach(() => {
	temp = useTempAgentDir();
	setModelsDevForTest(undefined);
});

afterEach(() => {
	temp.cleanup();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

const catalogResponse = () =>
	vi.stubGlobal("fetch", async (url: string) =>
		new Response(
			JSON.stringify(
				url.includes("client_version")
					? { models: [{ slug: "model-x", context_window: 500000, max_tokens: 128000, supported_reasoning_levels: [{ effort: "low" }] }] }
					: { data: [{ id: "model-x", owned_by: "openai" }, { id: "other", owned_by: "custom" }] },
			),
		),
	);

describe("escapeConfigValue", () => {
	it("转义 $ 和开头的 !，避免被 pi 当成环境变量或命令", () => {
		expect(escapeConfigValue("sk-abc")).toBe("sk-abc");
		expect(escapeConfigValue("a$HOME")).toBe("a$$HOME");
		expect(escapeConfigValue("!rm -rf")).toBe("$!rm -rf");
		expect(escapeConfigValue("$$")).toBe("$$$$");
	});
});

describe("normalizeRoot", () => {
	it("去掉末尾的 / 和 /v1", () => {
		expect(normalizeRoot(" https://x.test/v1/ ")).toBe("https://x.test");
		expect(normalizeRoot("https://x.test/api")).toBe("https://x.test/api");
	});
});

describe("validateName", () => {
	it("拒绝不合规的名字和 pi 自带服务商的名字", () => {
		expect(() => validateName("cpa")).not.toThrow();
		expect(() => validateName("CPA")).toThrow();
		expect(() => validateName("my relay")).toThrow();
		expect(() => validateName("openai")).toThrow(/自带/);
	});
});

describe("Endpoints", () => {
	it("没有密钥或没有启用模型时不注册", () => {
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "cpa", baseUrl: "https://cpa.test/v1", enabled: [], overrides: {} });
		expect(endpoints.service("cpa")?.baseUrl).toBe("https://cpa.test");
		expect(providers.has("cpa")).toBe(false);

		endpoints.setKey("cpa", "sk-1");
		expect(providers.has("cpa")).toBe(false);

		endpoints.setEnabled("cpa", "model-x", true);
		expect(providers.get("cpa")?.models?.map((model) => model.id)).toEqual(["model-x"]);
		expect(providers.get("cpa")?.apiKey).toBe("sk-1");

		endpoints.setEnabled("cpa", "model-x", false);
		expect(providers.has("cpa")).toBe(false);
	});

	it("停用服务时注销，模型选择保留，编辑设置不改变开关", () => {
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "cpa", baseUrl: "https://cpa.test", enabled: ["model-x"], overrides: {} });
		endpoints.setKey("cpa", "sk-1");
		expect(providers.has("cpa")).toBe(true);

		endpoints.setServiceDisabled("cpa", true);
		expect(providers.has("cpa")).toBe(false);
		expect(endpoints.status()[0].disabled).toBe(true);
		expect(endpoints.service("cpa")?.enabled).toEqual(["model-x"]);

		endpoints.saveService({ name: "cpa", displayName: "CPA", baseUrl: "https://cpa.test" } as never, "cpa");
		expect(endpoints.service("cpa")?.disabled).toBe(true);
		expect(providers.has("cpa")).toBe(false);

		endpoints.setServiceDisabled("cpa", false);
		expect(providers.get("cpa")?.models?.map((model) => model.id)).toEqual(["model-x"]);
		expect(readFileSync(join(temp.dir, "endpoints.json"), "utf8")).not.toContain("disabled");
	});

	it("密钥单独存放，配置文件里没有密钥", () => {
		const { pi } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "cpa", baseUrl: "https://cpa.test", enabled: [], overrides: {} });
		endpoints.setKey("cpa", "sk-secret");
		expect(readFileSync(join(temp.dir, "endpoints.json"), "utf8")).not.toContain("sk-secret");
		expect(JSON.parse(readFileSync(join(temp.dir, "endpoints-auth.json"), "utf8"))).toEqual({ cpa: { apiKey: "sk-secret" } });
		if (process.platform !== "win32") expect(statSync(join(temp.dir, "endpoints-auth.json")).mode & 0o777).toBe(0o600);
	});

	it("设置了环境变量时优先用它，交给 pi 的是 ${NAME}", () => {
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "cpa", baseUrl: "https://cpa.test", apiKeyEnv: "CPA_KEY", enabled: ["m"], overrides: {} });
		endpoints.setKey("cpa", "from-file");
		expect(providers.get("cpa")?.apiKey).toBe("from-file");

		vi.stubEnv("CPA_KEY", "from-env");
		endpoints.registerAll();
		expect(endpoints.keySource("cpa")).toBe("env");
		expect(providers.get("cpa")?.apiKey).toBe("${CPA_KEY}");
	});

	it("刷新目录后写缓存，重启后从缓存注册", async () => {
		catalogResponse();
		const first = fakePi();
		const endpoints = new Endpoints(first.pi);
		endpoints.saveService({ name: "cpa", baseUrl: "https://cpa.test", enabled: ["model-x"], overrides: {} });
		endpoints.setKey("cpa", "sk-1");
		await endpoints.refresh("cpa");
		endpoints.register("cpa");
		expect(first.providers.get("cpa")?.models?.[0]).toMatchObject({ id: "model-x", contextWindow: 500000 });

		vi.unstubAllGlobals();
		const second = fakePi();
		new Endpoints(second.pi).registerAll();
		expect(second.providers.get("cpa")?.models?.[0]).toMatchObject({ id: "model-x", contextWindow: 500000 });
	});

	it("刷新失败时保留旧缓存并记录原因", async () => {
		catalogResponse();
		const { pi } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "cpa", baseUrl: "https://cpa.test", enabled: [], overrides: {} });
		endpoints.setKey("cpa", "sk-1");
		await endpoints.refresh("cpa");
		vi.stubGlobal("fetch", async () => new Response("当前分组上游负载已饱和", { status: 503 }));
		await expect(endpoints.refresh("cpa")).rejects.toThrow();
		expect(endpoints.catalog("cpa")?.models).toHaveLength(2);
		expect(endpoints.status()[0].error).toContain("当前分组上游负载已饱和");
	});

	it("refreshModels 返回最新的启用模型", async () => {
		catalogResponse();
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "cpa", baseUrl: "https://cpa.test", enabled: ["model-x"], overrides: {} });
		endpoints.setKey("cpa", "sk-1");
		const refresh = providers.get("cpa")?.refreshModels;
		const offline = await refresh?.({ allowNetwork: false, signal: new AbortController().signal } as never);
		expect(offline?.[0]).toMatchObject({ id: "model-x", contextWindow: 128000 });
		const online = await refresh?.({ allowNetwork: true, signal: new AbortController().signal } as never);
		expect(online?.[0]).toMatchObject({ id: "model-x", contextWindow: 500000 });
	});

	it("改名时带上密钥和缓存，删除时一并清掉", () => {
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "a", baseUrl: "https://a.test", enabled: ["m"], overrides: {} });
		endpoints.setKey("a", "sk-1");
		endpoints.saveService({ name: "b", baseUrl: "https://a.test" } as never, "a");
		expect(endpoints.service("b")?.enabled).toEqual(["m"]);
		expect(endpoints.apiKey("b")).toBe("sk-1");
		expect(providers.has("a")).toBe(false);
		expect(providers.has("b")).toBe(true);

		endpoints.removeService("b");
		expect(providers.has("b")).toBe(false);
		expect(JSON.parse(readFileSync(join(temp.dir, "endpoints-auth.json"), "utf8"))).toEqual({});
	});

	it("拒绝重名和非 http 地址", () => {
		const { pi } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "a", baseUrl: "https://a.test", enabled: [], overrides: {} });
		expect(() => endpoints.saveService({ name: "a", baseUrl: "https://a.test", enabled: [], overrides: {} })).toThrow(/已经有/);
		expect(() => endpoints.saveService({ name: "c", baseUrl: "ftp://a.test", enabled: [], overrides: {} })).toThrow(/http/);
	});

	it("缓存文件损坏时当作没有缓存", () => {
		writeFileSync(join(temp.dir, "endpoints-cache.json"), "{oops");
		const { pi } = fakePi();
		expect(() => new Endpoints(pi)).not.toThrow();
	});

	it("缓存文件被截断时，服务名是 constructor 也不会读到继承的属性", () => {
		writeFileSync(
			join(temp.dir, "endpoints.json"),
			JSON.stringify({ services: [{ name: "constructor", baseUrl: "https://c.test", enabled: ["model-x"], overrides: {} }] }),
		);
		writeFileSync(join(temp.dir, "endpoints-cache.json"), '{"constructor": {"fetchedAt": 1, "mod');
		const endpoints = new Endpoints(fakePi().pi);
		expect(endpoints.status()[0]).toMatchObject({ name: "constructor", catalogSize: undefined, missing: [] });
		expect(endpoints.updates("constructor")).toEqual([]);
	});

	it("模型 id 是 constructor 时不会把继承的属性当成手动设置", () => {
		writeFileSync(
			join(temp.dir, "endpoints.json"),
			JSON.stringify({ services: [{ name: "cpa", baseUrl: "https://cpa.test", enabled: ["constructor"], overrides: {} }] }),
		);
		const endpoints = new Endpoints(fakePi().pi);
		expect(endpoints.models("cpa").find((model) => model.id === "constructor")?.name.value).toBe("constructor");
		// 编辑服务时传入的 overrides 同样整理成没有原型的对象。
		endpoints.saveService({ name: "cpa", baseUrl: "https://cpa.test", overrides: {} } as never, "cpa");
		expect(endpoints.models("cpa").find((model) => model.id === "constructor")?.name.value).toBe("constructor");
	});
});

describe("Endpoints 的校验和并发", () => {
	it("交给 pi 的请求头按字面值转义，非字符串的值被拒绝", () => {
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "a", baseUrl: "https://a.test", headers: { "X-Token": "!echo hi", "X-Price": "$5" }, enabled: ["m"], overrides: {} });
		endpoints.setKey("a", "k");
		expect(providers.get("a")?.models?.[0].headers).toEqual({ "X-Token": "$!echo hi", "X-Price": "$$5" });
		expect(() => endpoints.saveService({ name: "b", baseUrl: "https://b.test", headers: { X: 1 } as never, enabled: [], overrides: {} })).toThrow(/字符串/);
	});

	it("校验环境变量名、协议和手动设置", () => {
		const { pi } = fakePi();
		const endpoints = new Endpoints(pi);
		expect(() => endpoints.saveService({ name: "a", baseUrl: "https://a.test", apiKeyEnv: "$KEY", enabled: [], overrides: {} })).toThrow(/环境变量/);
		expect(() => endpoints.saveService({ name: "a", baseUrl: "https://a.test", defaultApi: "nope", enabled: [], overrides: {} })).toThrow(/协议/);
		endpoints.saveService({ name: "a", baseUrl: "https://a.test", enabled: [], overrides: {} });
		expect(() => endpoints.setOverride("a", "m", { contextWindow: -1 })).toThrow(/上下文/);
		expect(() => endpoints.setOverride("a", "m", { api: "nope" })).toThrow(/协议/);
		expect(() => endpoints.setOverride("a", "m", { thinkingLevels: ["ultra"] })).toThrow(/思考档位/);
		expect(() => endpoints.setOverride("a", "m", { cost: { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 } })).toThrow(/价格/);
		expect(() => endpoints.setOverride("a", "m", { compat: [] as never })).toThrow(/compat/);
		// compat 的字段值为 null 表示删掉抄来的字段，原样保存。
		endpoints.setOverride("a", "m", { compat: { supportsStrictTools: null } });
		expect(endpoints.service("a")?.overrides.m.compat).toEqual({ supportsStrictTools: null });
	});

	it("刷新期间删除服务时不写回过期目录", async () => {
		let release: (value: Response) => void = () => {};
		vi.stubGlobal("fetch", (url: string) =>
			url.includes("client_version") ? Promise.resolve(new Response("{}")) : new Promise<Response>((resolve) => (release = resolve)),
		);
		const { pi } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "a", baseUrl: "https://a.test", enabled: [], overrides: {} });
		endpoints.setKey("a", "k");
		const pending = endpoints.refresh("a");
		await new Promise((resolve) => setTimeout(resolve, 0));
		endpoints.removeService("a");
		release(new Response(JSON.stringify({ data: [{ id: "m" }] })));
		await pending;
		const cacheFile = join(temp.dir, "endpoints-cache.json");
		expect(existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, "utf8")) : {}).toEqual({});
	});

	it("改名时带走错误记录", async () => {
		vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
		const { pi } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "a", baseUrl: "https://a.test", enabled: [], overrides: {} });
		endpoints.setKey("a", "k");
		await expect(endpoints.refresh("a")).rejects.toThrow();
		endpoints.saveService({ name: "b", baseUrl: "https://a.test", enabled: [], overrides: {} }, "a");
		endpoints.saveService({ name: "a", baseUrl: "https://new.test", enabled: [], overrides: {} });
		expect(endpoints.status().find((status) => status.name === "a")?.error).toBeUndefined();
		expect(endpoints.status().find((status) => status.name === "b")?.error).toContain("down");
	});

	it("配置错误修好后不再显示，之前的刷新错误照旧", async () => {
		const write = (baseUrl: string) =>
			writeFileSync(join(temp.dir, "endpoints.json"), JSON.stringify({ services: [{ name: "a", baseUrl, enabled: ["m"], overrides: {} }] }));
		vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
		write("ftp://a.test");
		const endpoints = new Endpoints(fakePi().pi);
		endpoints.registerAll();
		expect(endpoints.status()[0].error).toContain("http");
		endpoints.saveService({ name: "a", baseUrl: "https://a.test", overrides: {} } as never, "a");
		expect(endpoints.status()[0].error).toBeUndefined();

		endpoints.setKey("a", "k");
		await expect(endpoints.refresh("a")).rejects.toThrow();
		expect(endpoints.status()[0].error).toContain("down");
		endpoints.setEnabled("a", "n", true);
		expect(endpoints.status()[0].error).toContain("down");
	});

	describe("保存中途失败", () => {
		/** 临时文件的位置被目录占住，写入失败；返回解除的函数。 */
		const block = (file: string) => {
			const path = join(temp.dir, `${file}.${process.pid}.tmp`);
			mkdirSync(path);
			return () => rmSync(path, { recursive: true });
		};
		const read = (file: string) => JSON.parse(readFileSync(join(temp.dir, file), "utf8"));
		function setup() {
			writeFileSync(join(temp.dir, "endpoints.json"), JSON.stringify({ services: [{ name: "a", baseUrl: "https://a.test", enabled: ["m"], overrides: {} }] }));
			writeFileSync(join(temp.dir, "endpoints-auth.json"), JSON.stringify({ a: { apiKey: "sk-a" } }));
			writeFileSync(join(temp.dir, "endpoints-cache.json"), JSON.stringify({ a: { baseUrl: "https://a.test", fetchedAt: 1, codex: false, models: [{ id: "m" }] } }));
			const fake = fakePi();
			const endpoints = new Endpoints(fake.pi);
			endpoints.registerAll();
			return { ...fake, endpoints };
		}
		const rename = (endpoints: Endpoints) => endpoints.saveService({ name: "b", baseUrl: "https://a.test" } as never, "a");

		it.each(["endpoints.json", "endpoints-auth.json", "endpoints-cache.json"])("改名时 %s 写不了：磁盘和内存里都还是旧名，密钥和目录还在", (file) => {
			const { endpoints, providers } = setup();
			const unblock = block(file);
			expect(() => rename(endpoints)).toThrow();
			unblock();
			for (const current of [endpoints, new Endpoints(fakePi().pi)]) {
				expect(current.config.services.map((service) => service.name)).toEqual(["a"]);
				expect(current.apiKey("a")).toBe("sk-a");
				expect(current.catalog("a")?.models).toEqual([{ id: "m" }]);
			}
			expect([...providers.keys()]).toEqual(["a"]);
			// 解除后可以重试，不留下旧名下的密钥。
			rename(endpoints);
			expect(endpoints.apiKey("b")).toBe("sk-a");
			expect(read("endpoints-auth.json")).toEqual({ b: { apiKey: "sk-a" } });
			expect(Object.keys(read("endpoints-cache.json"))).toEqual(["b"]);
		});

		it("改名同时换地址时带走密钥，不带走旧目录", () => {
			const { endpoints } = setup();
			endpoints.saveService({ name: "b", baseUrl: "https://new.test" } as never, "a");
			expect(endpoints.apiKey("b")).toBe("sk-a");
			expect(endpoints.catalog("b")).toBeUndefined();
			expect(read("endpoints-cache.json")).toEqual({});
		});

		it("删除时密钥清不掉：报错，服务照样删除并注销；再新建同名服务时不沿用旧密钥和旧目录", () => {
			const { endpoints, providers } = setup();
			const unblock = block("endpoints-auth.json");
			expect(() => endpoints.removeService("a")).toThrow("已删除，但清理");
			unblock();
			expect(endpoints.config.services).toEqual([]);
			expect(providers.size).toBe(0);
			expect(read("endpoints-auth.json")).toHaveProperty("a");
			endpoints.saveService({ name: "a", baseUrl: "https://other.test", enabled: ["m"], overrides: {} });
			expect(endpoints.apiKey("a")).toBeUndefined();
			expect(endpoints.catalog("a")).toBeUndefined();
			expect(read("endpoints-auth.json")).toEqual({});
		});
	});

	describe("请求目录期间别的 pi 改了服务", () => {
		const readCache = () => loadCache();

		/** 两个实例共用一个服务 a，`first` 请求旧地址的目录，等 `change` 用另一个实例改完再返回。 */
		async function refreshDuring(change: (other: Endpoints) => unknown) {
			let respond = () => {};
			const gate = new Promise<void>((resolve) => {
				respond = resolve;
			});
			vi.stubGlobal("fetch", async (url: string) => {
				const old = url.startsWith("https://a.test");
				if (old) await gate;
				return new Response(JSON.stringify({ data: [{ id: old ? "old" : "new" }] }));
			});
			const first = new Endpoints(fakePi().pi);
			first.saveService({ name: "a", baseUrl: "https://a.test", enabled: ["old"], overrides: {} });
			first.setKey("a", "k");
			const other = new Endpoints(fakePi().pi);
			const refreshing = first.refresh("a");
			await change(other);
			respond();
			await refreshing;
			return first;
		}

		it("改了地址：不覆盖新地址的目录；本进程仍用旧地址，内存里用刚取到的目录", async () => {
			const first = await refreshDuring(async (other) => {
				other.saveService({ name: "a", baseUrl: "https://b.test" } as never, "a");
				await other.refresh("a");
			});
			expect(readCache().a).toMatchObject({ baseUrl: "https://b.test", models: [{ id: "new" }] });
			expect(first.service("a")?.baseUrl).toBe("https://a.test");
			expect(first.catalog("a")).toMatchObject({ baseUrl: "https://a.test", models: [{ id: "old" }] });
		});

		it("删除或改名：旧名下不写目录", async () => {
			await refreshDuring((other) => other.removeService("a"));
			expect(readCache()).not.toHaveProperty("a");
			writeFileSync(join(temp.dir, "endpoints.json"), JSON.stringify({ services: [] }));
			await refreshDuring((other) => other.saveService({ name: "c", baseUrl: "https://a.test" } as never, "a"));
			expect(readCache()).not.toHaveProperty("a");
		});

		it("配置文件读不了时无法核对，照常写缓存", async () => {
			await refreshDuring(() => writeFileSync(join(temp.dir, "endpoints.json"), "{ broken"));
			expect(readCache().a).toMatchObject({ baseUrl: "https://a.test", models: [{ id: "old" }] });
		});
	});

	it("别的 pi 删掉服务后，本进程新建或改名成同名的服务不显示旧的刷新错误", async () => {
		vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
		const first = new Endpoints(fakePi().pi);
		const second = new Endpoints(fakePi().pi);
		const error = (name: string) => first.status().find((status) => status.name === name)?.error;
		const failed = async () => {
			first.setKey("a", "k");
			await expect(first.refresh("a")).rejects.toThrow();
			second.removeService("a");
		};
		first.saveService({ name: "a", baseUrl: "https://a.test", enabled: [], overrides: {} });
		await failed();
		first.saveService({ name: "a", baseUrl: "https://new.test", enabled: [], overrides: {} });
		expect(error("a")).toBeUndefined();
		await failed();
		first.saveService({ name: "b", baseUrl: "https://b.test", enabled: [], overrides: {} });
		first.saveService({ name: "a", baseUrl: "https://b.test" } as never, "b");
		expect(error("a")).toBeUndefined();
	});

	it("注册失败的服务删除后，新建同名服务不显示旧的注册错误", () => {
		const { pi } = fakePi();
		pi.registerProvider = () => {
			throw new Error("注册被拒绝");
		};
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "a", baseUrl: "https://a.test", enabled: ["m"], overrides: {} });
		endpoints.setKey("a", "k");
		expect(endpoints.status()[0].syncError).toContain("注册被拒绝");
		endpoints.removeService("a");
		endpoints.saveService({ name: "a", baseUrl: "https://a.test", enabled: ["m"], overrides: {} });
		expect(endpoints.status()[0].syncError).toBeUndefined();
	});

	it("另一个 pi 进程的修改不会被覆盖", () => {
		const first = new Endpoints(fakePi().pi);
		const second = new Endpoints(fakePi().pi);
		first.saveService({ name: "a", baseUrl: "https://a.test", enabled: [], overrides: {} });
		second.saveService({ name: "b", baseUrl: "https://b.test", enabled: [], overrides: {} });
		first.setEnabled("a", "m", true);
		const saved = JSON.parse(readFileSync(join(temp.dir, "endpoints.json"), "utf8"));
		expect(saved.services.map((service: { name: string }) => service.name)).toEqual(["a", "b"]);
	});

	it("配置文件损坏时照常加载，拒绝修改并保留原文件", () => {
		writeFileSync(join(temp.dir, "endpoints.json"), "{broken");
		const endpoints = new Endpoints(fakePi().pi);
		expect(endpoints.loadError).toContain("endpoints.json");
		expect(() => endpoints.saveService({ name: "a", baseUrl: "https://a.test", enabled: [], overrides: {} })).toThrow(/reload/);
		expect(readFileSync(join(temp.dir, "endpoints.json"), "utf8")).toBe("{broken");
	});

	it("手工写坏的服务不注册，并记录原因", () => {
		writeFileSync(
			join(temp.dir, "endpoints.json"),
			JSON.stringify({ services: [{ name: "openai", baseUrl: "https://x.test", enabled: ["m"] }, { name: "nourl", enabled: ["m"] }] }),
		);
		writeFileSync(join(temp.dir, "endpoints-auth.json"), JSON.stringify({ openai: { apiKey: "k" }, nourl: { apiKey: "k" } }));
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.registerAll();
		expect(providers.size).toBe(0);
		expect(endpoints.status().map((status) => status.error)).toEqual([expect.stringContaining("自带"), expect.stringContaining("地址")]);
	});
});

describe("Anthropic 会话亲和请求头", () => {
	it.each([
		{ affinity: undefined, sessionId: "pi-session", expected: "pi-session" },
		{ affinity: false, sessionId: "pi-session", expected: null },
		{ affinity: true, sessionId: "pi-session", expected: "pi-session" },
		{ affinity: undefined, sessionId: undefined, expected: null },
	])("按 compat 和会话 ID 发送 x-session-affinity：$affinity / $sessionId", async ({ affinity, sessionId, expected }) => {
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({
			name: "cpa",
			baseUrl: "https://cpa.test",
			enabled: ["claude-custom"],
			overrides: affinity === undefined ? {} : { "claude-custom": { compat: { sendSessionAffinityHeaders: affinity } } },
		});
		endpoints.setKey("cpa", "k");
		const provider = providers.get("cpa");
		const config = provider?.models?.[0];
		expect(config).toMatchObject({ compat: { sendSessionAffinityHeaders: affinity ?? true } });

		let sent: Headers | undefined;
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			sent = new Headers(init.headers);
			return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "stop" } }), { status: 400 });
		});
		const model = { ...config, provider: "cpa" } as never;
		const stream = provider?.streamSimple?.(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never,
			{ apiKey: "k", sessionId },
		);
		await stream?.result();
		expect(sent).toBeDefined();
		expect(sent?.get("x-session-affinity")).toBe(expected);
		expect(sent?.get("x-session-id")).toBeNull();
	});
});

describe("Anthropic beta", () => {
	it("请求头里的 anthropic-beta 和 1M 上下文 beta 追加到 pi 自己的 beta 列表", async () => {
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({
			name: "a",
			baseUrl: "https://a.test",
			headers: { "anthropic-beta": "x-test-beta", "X-Title": "pi" },
			enabled: ["claude-opus-5-5"],
			overrides: {},
		});
		endpoints.setKey("a", "k");
		const provider = providers.get("a");
		const config = provider?.models?.[0];
		expect(config?.headers).toEqual({ "X-Title": "pi" });

		let sent: Headers | undefined;
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			sent = new Headers(init.headers);
			return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "stop" } }), { status: 400 });
		});
		const model = { ...config, provider: "a" } as never;
		const stream = provider?.streamSimple?.(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never, { apiKey: "k" });
		await stream?.result();
		const betas = sent?.get("anthropic-beta")?.split(",") ?? [];
		expect(betas).toContain("x-test-beta");
		expect(betas).toContain("context-1m-2025-08-07");
		// pi 自己算出的 beta 仍在
		expect(betas.length).toBeGreaterThan(2);
		expect(sent?.get("x-title")).toBe("pi");
	});
});

describe("models.dev", () => {
	const devModels = {
		moonshotai: {
			"dev-chat-9": {
				name: "Dev Chat",
				limit: { context: 777000, output: 7000 },
				capabilities: { reasoning: { supported: false } },
				cost: { text: { input: { price: 1 }, output: { price: 2 } } },
			},
		},
		typesafe: { "jev-test-1": { type: "decision", limit: { context: 64000 } } },
	};
	const v2 = Object.fromEntries(Object.entries(devModels).map(([provider, models]) => [provider, { id: provider, models }]));

	/** 服务目录里有 dev-chat-9 和 jev-test-1，models.dev 按 `modelsDev` 返回。返回请求过的地址。 */
	function stubNetwork(modelsDev: () => Response = () => new Response(JSON.stringify(v2), { headers: { ETag: '"e"' } })) {
		const urls: string[] = [];
		vi.stubGlobal("fetch", async (url: string) => {
			urls.push(url);
			if (url === MODELS_DEV_URL) return modelsDev();
			return new Response(
				JSON.stringify(url.includes("client_version") ? { data: [] } : { data: [{ id: "dev-chat-9", owned_by: "custom" }, { id: "jev-test-1", owned_by: "custom" }] }),
			);
		});
		return urls;
	}

	/** 和 pi 一样：注册服务商后以 allowNetwork: false 调用 refreshModels。 */
	function reentrantPi() {
		const fake = fakePi();
		let registrations = 0;
		const register = fake.pi.registerProvider;
		fake.pi.registerProvider = ((name: string, config: Parameters<typeof register>[1]) => {
			registrations++;
			register(name, config);
			void config.refreshModels?.({ allowNetwork: false, signal: new AbortController().signal } as never);
		}) as typeof register;
		return { ...fake, registrations: () => registrations };
	}

	const writeModelsDev = () =>
		writeFileSync(
			join(temp.dir, "endpoints-modelsdev.json"),
			JSON.stringify({ version: 1, fetchedAt: Date.now(), checkedAt: Date.now(), providers: devModels }),
		);

	it("启动时读本地文件，不访问网络", () => {
		writeModelsDev();
		const urls = stubNetwork();
		const { pi, providers } = fakePi();
		const setup = new Endpoints(pi);
		setup.saveService({ name: "cpa", baseUrl: "https://cpa.test", enabled: ["dev-chat-9"], overrides: {} });
		setup.setKey("cpa", "k");
		new Endpoints(pi).registerAll();
		expect(providers.get("cpa")?.models?.[0]).toMatchObject({ contextWindow: 777000, maxTokens: 7000, reasoning: false });
		expect(urls).toEqual([]);
	});

	it("refreshModels 刷新目录后在后台拉 models.dev，拿到新数据后重新注册，不会循环", async () => {
		const urls = stubNetwork();
		const { pi, providers, registrations } = reentrantPi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "cpa", baseUrl: "https://cpa.test", enabled: ["dev-chat-9"], overrides: {} });
		endpoints.setKey("cpa", "k");
		const refresh = () => providers.get("cpa")?.refreshModels?.({ allowNetwork: true, signal: new AbortController().signal } as never);

		const first = await refresh();
		expect(first?.[0]).toMatchObject({ contextWindow: 128000 });
		const before = registrations();
		await endpoints.updateModelsDev();
		expect(urls.filter((url) => url === MODELS_DEV_URL)).toHaveLength(1);
		expect(providers.get("cpa")?.models?.[0]).toMatchObject({ contextWindow: 777000, cost: { input: 1, output: 2 } });
		expect(registrations()).toBe(before + 1);

		// 24 小时内再次刷新不再请求 models.dev。
		await refresh();
		await endpoints.updateModelsDev();
		expect(urls.filter((url) => url === MODELS_DEV_URL)).toHaveLength(1);
	});

	it("allowNetwork 为 false 时不访问网络", async () => {
		const urls = stubNetwork();
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "cpa", baseUrl: "https://cpa.test", enabled: ["dev-chat-9"], overrides: {} });
		endpoints.setKey("cpa", "k");
		await providers.get("cpa")?.refreshModels?.({ allowNetwork: false, signal: new AbortController().signal } as never);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(urls).toEqual([]);
		expect(endpoints.needsModelsDev()).toBe(true);
	});

	it("只在没停用、有密钥的服务里有模型用到 models.dev 或默认值时才需要", () => {
		const endpoints = new Endpoints(fakePi().pi);
		expect(endpoints.needsModelsDev()).toBe(false);
		endpoints.saveService({ name: "cpa", baseUrl: "https://cpa.test", enabled: ["m"], overrides: {} });
		expect(endpoints.needsModelsDev()).toBe(false);
		endpoints.setKey("cpa", "k");
		expect(endpoints.needsModelsDev()).toBe(true);
		endpoints.setServiceDisabled("cpa", true);
		expect(endpoints.needsModelsDev()).toBe(false);
		endpoints.setServiceDisabled("cpa", false);
		endpoints.setOverride("cpa", "m", {
			contextWindow: 1000,
			maxTokens: 100,
			input: ["text"],
			thinkingLevels: [],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		expect(endpoints.needsModelsDev()).toBe(false);
	});

	it("不需要时不拉取", async () => {
		const urls = stubNetwork();
		const endpoints = new Endpoints(fakePi().pi);
		await endpoints.updateModelsDev();
		expect(urls).toEqual([]);
	});

	it("不是对话模型的不注册，不能启用，已启用的可以停用", () => {
		writeModelsDev();
		writeFileSync(
			join(temp.dir, "endpoints.json"),
			JSON.stringify({ services: [{ name: "cpa", baseUrl: "https://cpa.test", enabled: ["jev-test-1", "dev-chat-9"] }] }),
		);
		writeFileSync(join(temp.dir, "endpoints-auth.json"), JSON.stringify({ cpa: { apiKey: "k" } }));
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.registerAll();
		expect(providers.get("cpa")?.models?.map((model) => model.id)).toEqual(["dev-chat-9"]);
		expect(endpoints.models("cpa").find((model) => model.id === "jev-test-1")).toMatchObject({ hidden: true, modelType: "decision" });

		expect(() => endpoints.setEnabled("cpa", "jev-test-1", true)).toThrow("jev-test-1 是分类模型，pi 不能拿它对话");
		endpoints.setEnabled("cpa", "jev-test-1", false);
		expect(endpoints.service("cpa")?.enabled).toEqual(["dev-chat-9"]);
	});

	it("只启用了非对话模型时不注册服务", () => {
		writeModelsDev();
		writeFileSync(join(temp.dir, "endpoints.json"), JSON.stringify({ services: [{ name: "cpa", baseUrl: "https://cpa.test", enabled: ["jev-test-1"] }] }));
		writeFileSync(join(temp.dir, "endpoints-auth.json"), JSON.stringify({ cpa: { apiKey: "k" } }));
		const { pi, providers } = fakePi();
		new Endpoints(pi).registerAll();
		expect(providers.has("cpa")).toBe(false);
	});
});

describe("图像模型", () => {
	const imageIds = (name: string, providers: ReturnType<typeof fakePi>["providers"]) =>
		(providers.get(name)?.models ?? []).filter((model) => model.type === "image").map((model) => model.id);

	it("只有图像模型的服务也注册，模型排在对话模型后面，带图像协议和实现", () => {
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "relay", baseUrl: "https://relay.test/v1", headers: { "X-Price": "$5" }, enabled: [], overrides: {} });
		endpoints.setKey("relay", "sk-1");
		expect(providers.has("relay")).toBe(false);

		endpoints.setImageModel("relay", " codex/gpt-image-2 ", true);
		const config = providers.get("relay");
		expect(config?.models).toEqual([
			{
				type: "image",
				id: "codex/gpt-image-2",
				name: "codex/gpt-image-2",
				api: "pi-endpoints-images",
				baseUrl: "https://relay.test/v1",
				headers: { "X-Price": "$$5" },
				input: ["text", "image"],
				output: ["image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		]);
		expect(typeof config?.images?.["pi-endpoints-images"]?.generateImages).toBe("function");

		endpoints.setEnabled("relay", "model-x", true);
		expect(providers.get("relay")?.models?.map((model) => [model.type ?? "chat", model.id])).toEqual([
			["chat", "model-x"],
			["image", "codex/gpt-image-2"],
		]);

		endpoints.setEnabled("relay", "model-x", false);
		endpoints.setImageModel("relay", "codex/gpt-image-2", false);
		expect(providers.has("relay")).toBe(false);
		expect(JSON.parse(readFileSync(join(temp.dir, "endpoints.json"), "utf8")).services[0]).not.toHaveProperty("images");
	});

	it("重复添加不重复记录，空 ID 报错，停用服务或没有密钥时不注册", () => {
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "relay", baseUrl: "https://relay.test", enabled: [], overrides: {} });
		endpoints.setImageModel("relay", "img", true);
		expect(providers.has("relay")).toBe(false);
		endpoints.setKey("relay", "sk-1");
		endpoints.setImageModel("relay", "img", true);
		expect(endpoints.service("relay")?.images).toEqual(["img"]);
		expect(() => endpoints.setImageModel("relay", "  ", true)).toThrow("图像模型的 ID 不能为空");
		expect(() => endpoints.setImageModel("nope", "img", true)).toThrow("没有名为 nope 的服务");

		endpoints.setServiceDisabled("relay", true);
		expect(providers.has("relay")).toBe(false);
		endpoints.setServiceDisabled("relay", false);
		expect(imageIds("relay", providers)).toEqual(["img"]);
	});

	it("refreshModels 返回的列表带上图像模型", async () => {
		catalogResponse();
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "cpa", baseUrl: "https://cpa.test", enabled: ["model-x"], overrides: {} });
		endpoints.setKey("cpa", "sk-1");
		endpoints.setImageModel("cpa", "img", true);
		const refresh = providers.get("cpa")?.refreshModels;
		const offline = await refresh?.({ allowNetwork: false, signal: new AbortController().signal } as never);
		expect(offline?.map((model) => model.id)).toEqual(["model-x", "img"]);
		const online = await refresh?.({ allowNetwork: true, signal: new AbortController().signal } as never);
		expect(online?.map((model) => [model.type ?? "chat", model.id])).toEqual([
			["chat", "model-x"],
			["image", "img"],
		]);
	});

	it("编辑服务设置时保留图像模型，改名时跟着服务走", () => {
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "a", baseUrl: "https://a.test", enabled: [], overrides: {} });
		endpoints.setKey("a", "sk-1");
		endpoints.setImageModel("a", "img", true);
		endpoints.saveService({ name: "a", displayName: "A", baseUrl: "https://a.test" } as never, "a");
		expect(endpoints.service("a")?.images).toEqual(["img"]);
		endpoints.saveService({ name: "b", baseUrl: "https://a.test" } as never, "a");
		expect(endpoints.service("b")?.images).toEqual(["img"]);
		expect(providers.has("a")).toBe(false);
		expect(imageIds("b", providers)).toEqual(["img"]);
	});

	it("手工写坏的 images 不注册，并记录原因", () => {
		const cases: [unknown, string][] = [
			["img", "图像模型要写成字符串数组"],
			[["img", ""], "图像模型的 ID 要是非空字符串"],
			[["img", 1], "图像模型的 ID 要是非空字符串"],
			[["img", "img"], "图像模型 img 重复了"],
			[[" img"], "图像模型 \" img\" 的首尾有空格"],
		];
		writeFileSync(
			join(temp.dir, "endpoints.json"),
			JSON.stringify({ services: cases.map(([images], index) => ({ name: `s${index}`, baseUrl: "https://x.test", enabled: ["m"], images })) }),
		);
		writeFileSync(join(temp.dir, "endpoints-auth.json"), JSON.stringify(Object.fromEntries(cases.map((_, index) => [`s${index}`, { apiKey: "k" }]))));
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.registerAll();
		expect(providers.size).toBe(0);
		expect(endpoints.status().map((status) => status.error)).toEqual(cases.map(([, error]) => error));
		// 写坏时拒绝修改，不把坏的项一起写回去。
		expect(() => endpoints.setImageModel("s0", "other", true)).toThrow("图像模型要写成字符串数组");
		expect(() => endpoints.setImageModel("s1", "other", true)).toThrow("图像模型的 ID 要是非空字符串");
	});

	it("已注册的服务在磁盘上写坏 images 后，refreshModels 不发布图像模型", async () => {
		const { pi, providers } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "relay", baseUrl: "https://relay.test", enabled: ["m"], overrides: {} });
		endpoints.setKey("relay", "sk-1");
		endpoints.setImageModel("relay", "img", true);
		const refresh = providers.get("relay")?.refreshModels;
		const config = JSON.parse(readFileSync(join(temp.dir, "endpoints.json"), "utf8"));
		config.services[0].images = ["img", " bad "];
		writeFileSync(join(temp.dir, "endpoints.json"), JSON.stringify(config));
		expect(() => endpoints.setImageModel("relay", "other", true)).toThrow("首尾有空格");
		// 别的修改成功后，内存换成了坏配置。之前注册的 refreshModels 可能还会被 pi 调用。
		endpoints.setEnabled("relay", "m", true);
		const models = await refresh?.({ allowNetwork: false, signal: new AbortController().signal } as never);
		expect(models?.map((model) => model.id)).toEqual(["m"]);
	});

	it("重复添加不改变顺序", () => {
		const { pi } = fakePi();
		const endpoints = new Endpoints(pi);
		endpoints.saveService({ name: "relay", baseUrl: "https://relay.test", enabled: [], overrides: {} });
		endpoints.setImageModel("relay", "a", true);
		endpoints.setImageModel("relay", "b", true);
		endpoints.setImageModel("relay", "a", true);
		expect(endpoints.service("relay")?.images).toEqual(["a", "b"]);
	});

});
