// 服务这一种提供商在服务端的行为：目录、启用、密钥和地址。

import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import { within } from "@earendil-works/pi-roam/v1/testing";
import { type FakeService, fakeService, json } from "./fake-service.ts";
import { account, type ServiceWorld, serviceWorld } from "./service-world.ts";

const KEY = "sk-test-0123456789";
const id = (value: string) => value as ModelId;

let world: ServiceWorld;
let service: FakeService;
beforeEach(async () => {
	service = await fakeService([
		{ id: "gpt-6.1-sol", owned_by: "openai", context_window: 400000, max_output_tokens: 128000, supported_reasoning_levels: ["low", "high"] },
		{ id: "claude-opus-5-5", owned_by: "anthropic", context_window: 1000000 },
	]);
	world = await serviceWorld();
});
afterEach(async () => {
	await world.close();
	await service.close();
});

it("新建后自动读取目录，没有启用的模型只出现在设置里", async () => {
	const made = await world.make({ address: `${service.address}/v1/`, key: KEY });
	await world.use(made, async (ref) => {
		const rows = await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		assert.deepEqual(rows.map((row) => [row.model, row.enabled]), [["gpt-6.1-sol", false], ["claude-opus-5-5", false]]);
		assert.equal(ref.settings!.value.address, service.address);
		assert.deepEqual(ref.models.value.rows, []);
		await ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled: true }, context);
		const { rows: models } = await until(ref.models, (now) => now.rows.length === 1, within("the enabled model", context));
		assert.equal(models[0]?.model, "gpt-6.1-sol");
		assert.equal(models[0]?.contextWindow, 400000);
	});
	assert.equal(service.requests[0]?.path, "/v1/models");
	assert.equal(service.requests[0]?.headers.authorization, `Bearer ${KEY}`);
	assert.deepEqual([...world.secrets.values()], [JSON.stringify({ key: KEY })]);
});

it("刷新失败时保留上次的目录，说明原因，返回的内容里去掉密钥", async () => {
	const made = await world.make({ address: service.address, key: KEY });
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		await ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled: true }, context);
		service.answer = (_request, response) => {
			json(response, 401, { error: { message: `invalid key ${KEY}`, header: `Authorization: Bearer ${KEY}` } });
			return true;
		};
		await assert.rejects(ref.refreshModels!({}, context), (error: Error) => !JSON.stringify(error, Object.getOwnPropertyNames(error)).includes(KEY));
		const { problem } = await until(ref.settings!, (now) => now.problem !== null, within("the problem", context));
		assert.equal(problem?.message.key, "refreshKey");
		assert.match(problem?.details ?? "", /invalid key \[redacted\]/);
		assert.ok(!JSON.stringify(ref.settings!.value).includes(KEY));
		assert.equal(ref.catalog!.value.length, 2);
		assert.equal(ref.models.value.rows.length, 1);
		assert.deepEqual(ref.info.value.catalog, { kind: "listed" });

		service.answer = undefined;
		service.models = [{ id: "gpt-6.1-sol", owned_by: "openai" }];
		await ref.refreshModels!({}, context);
		await until(ref.settings!, (now) => now.problem === null, within("the problem gone", context));
		await until(ref.catalog!, (now) => now.length === 1, within("the new catalog", context));
	});
});

it("第一次就读不到目录时说明列不出模型，不含地址", async () => {
	service.answer = (_request, response) => {
		response.writeHead(200, { "content-type": "text/html" });
		response.end("<html>login</html>");
		return true;
	};
	const made = await world.make({ address: service.address, key: KEY });
	await world.use(made, async (ref) => {
		const info = await until(ref.info, (now) => now.catalog.kind === "failed", within("the failure", context));
		assert.equal(info.catalog.kind === "failed" && info.catalog.message.key, "refreshFormat");
		assert.ok(!JSON.stringify(info).includes(service.address));
		assert.deepEqual(ref.modelsRefreshedAt.value, { kind: "never" });
	});
});

it("不跟随跳转，密钥不发给其他主机", async () => {
	const other = await fakeService([{ id: "gpt-6.1-sol" }]);
	try {
		service.answer = (request, response) => {
			response.writeHead(302, { location: `${other.address}${request.path}` });
			response.end();
			return true;
		};
		const made = await world.make({ address: service.address, key: KEY });
		await world.use(made, async (ref) => {
			const { problem } = await until(ref.settings!, (now) => now.problem !== null, within("the refusal", context));
			assert.deepEqual([problem?.message.key, problem?.message.params], ["refreshRedirect", [other.address]]);
		});
		assert.equal(other.requests.length, 0);
	} finally {
		await other.close();
	}
});

it("更换密钥后立即用新密钥刷新，旧密钥删除", async () => {
	const made = await world.make({ address: service.address, key: KEY });
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		const before = service.requests.length;
		await ref.signInAgain!({ attempt: await world.keyFor(ref, "  sk-second-987654  ") }, context);
		await eventually(() => service.requests.length > before);
		assert.equal(service.requests[before]?.headers.authorization, "Bearer sk-second-987654");
		const auth = await account(world, made, (each) => each.authorize({}, context));
		assert.deepEqual(auth.auth, { apiKey: "sk-second-987654", baseUrl: service.address });
	});
	assert.deepEqual([...world.secrets.values()], [JSON.stringify({ key: "sk-second-987654" })]);
});

it("空的和不能放进请求头的密钥不保存", async () => {
	const made = await world.make({ address: service.address, key: KEY });
	await world.use(made, async (ref) => {
		for (const [value, key] of [["   ", "keyEmpty"], ["sk-中文", "keyInvalid"], ["sk-a\nb", "keyInvalid"]] as const) {
			const attempt = await world.keyFor(ref, value);
			await assert.rejects(ref.signInAgain!({ attempt }, context), (error) => messageKey(error) === key);
		}
	});
	assert.deepEqual([...world.secrets.values()], [JSON.stringify({ key: KEY })]);
});

it("更换地址要同时换密钥，两个地址各自只收到自己的密钥", async () => {
	const next = await fakeService([{ id: "gpt-7-sol", owned_by: "openai" }]);
	try {
		const made = await world.make({ address: service.address, key: KEY });
		await world.use(made, async (ref) => {
			await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
			// 为当前地址填写的密钥不能用来换地址。
			const forOld = await world.keyFor(ref, "sk-for-old-address");
			await assert.rejects(ref.setAddress!({ address: next.address, attempt: forOld }, context), (error) => messageKey(error) === "changedMeanwhile");
			// 为新地址填写的密钥不能保存到当前地址。
			const forNew = await world.keyFor(ref, "sk-for-new-address", next.address);
			await assert.rejects(ref.signInAgain!({ attempt: forNew }, context), (error) => messageKey(error) === "changedMeanwhile");
			assert.equal(ref.settings!.value.address, service.address);
			assert.equal(next.requests.length, 0);

			const seen = service.requests.length;
			await ref.setAddress!({ address: `${next.address}/v1`, attempt: await world.keyFor(ref, "sk-new-address-1", `${next.address}/v1`) }, context);
			await until(ref.catalog!, (now) => now.length === 1 && now[0]?.model === "gpt-7-sol", within("the new address's catalog", context));
			assert.equal(ref.settings!.value.address, next.address);
			assert.equal(service.requests.length, seen, "旧地址不再收到请求");
			assert.ok(next.requests.every(({ headers }) => headers.authorization === "Bearer sk-new-address-1"));
			const auth = await account(world, made, (each) => each.authorize({}, context));
			assert.deepEqual(auth.auth, { apiKey: "sk-new-address-1", baseUrl: next.address });
		});
		assert.deepEqual([...world.secrets.values()], [JSON.stringify({ key: "sk-new-address-1" })]);
	} finally {
		await next.close();
	}
});

it("地址不合规时不能新建", async () => {
	for (const address of ["ftp://example.com", "example.com", "https://user:pass@example.com", "https://example.com/?key=1"]) {
		await assert.rejects(world.make({ address, key: KEY }));
	}
	assert.equal(world.secrets.size, 0);
});

it("停用后不再提供，目录里没有的和不能对话的不能启用", async () => {
	await world.close();
	world = await serviceWorld({ openai: { "text-vector-9": { type: "embedding" } } });
	service.models.push({ id: "text-vector-9", owned_by: "openai" });
	const made = await world.make({ address: service.address, key: KEY });
	await world.use(made, async (ref) => {
		const rows = await until(ref.catalog!, (now) => now.length === 3, within("the catalog", context));
		assert.deepEqual(rows.filter((row) => row.notChat !== undefined).map((row) => [row.model, row.notChat, row.hidden]), [["text-vector-9", "embedding", true]]);
		await assert.rejects(ref.setEnabled!({ model: id("text-vector-9"), enabled: true }, context), (error) => messageKey(error) === "cannotChat");
		await assert.rejects(ref.setEnabled!({ model: id("no-such"), enabled: true }, context), (error) => messageKey(error) === "notListed");
		await ref.setEnabled!({ model: id("claude-opus-5-5"), enabled: true }, context);
		assert.notEqual(await definition(made, "claude-opus-5-5"), null);
		await ref.setEnabled!({ model: id("claude-opus-5-5"), enabled: false }, context);
		await until(ref.models, (now) => now.rows.length === 0, within("none offered", context));
		assert.equal(await definition(made, "claude-opus-5-5"), null);
	});
});

it("已启用的模型从目录里消失后仍然保留，标为目录里没有", async () => {
	const made = await world.make({ address: service.address, key: KEY });
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		await ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled: true }, context);
		service.models = [{ id: "claude-opus-5-5", owned_by: "anthropic" }];
		await ref.refreshModels!({}, context);
		const rows = await until(ref.catalog!, (now) => now.some((row) => row.missing), within("the missing model", context));
		assert.deepEqual(rows.map((row) => [row.model, row.enabled, row.missing]), [["claude-opus-5-5", false, false], ["gpt-6.1-sol", true, true]]);
		assert.equal(ref.models.value.rows.length, 1);
	});
});

it("模型定义沿用共用的解析：协议、档位和 1M 上下文的 beta，地址是服务根地址", async () => {
	const made = await world.make({ address: service.address, key: KEY });
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		for (const model of ["gpt-6.1-sol", "claude-opus-5-5"]) await ref.setEnabled!({ model: id(model), enabled: true }, context);
		const gpt = await definition(made, "gpt-6.1-sol");
		assert.equal(gpt?.api, "openai-responses");
		assert.equal(gpt?.baseUrl, service.address);
		assert.equal(gpt?.maxTokens, 128000);
		assert.deepEqual(gpt?.thinkingLevelMap, { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null });
		assert.equal(gpt?.betas, undefined);
		const claude = await definition(made, "claude-opus-5-5");
		assert.equal(claude?.api, "anthropic-messages");
		assert.deepEqual(claude?.betas, ["context-1m-2025-08-07"]);
		// compat 从 pi-ai 自带目录抄来，再加上会话亲和。
		assert.equal((claude?.compat as Record<string, unknown>).sendSessionAffinityHeaders, true);
		assert.ok(Object.keys(claude?.compat as object).length > 1);
	});
});

it("打开“每系最新”时立即更换，关闭时只提示", async () => {
	const made = await world.make({ address: service.address, key: KEY });
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		await ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled: true }, context);
		service.models.push({ id: "gpt-6.2-sol", owned_by: "openai" });
		await ref.refreshModels!({}, context);
		const settings = await until(ref.settings!, (now) => now.pending.length > 0, within("the newer version", context));
		assert.deepEqual(settings.pending, [{ from: "gpt-6.1-sol", to: "gpt-6.2-sol" }]);
		assert.equal(ref.models.value.rows[0]?.model, "gpt-6.1-sol");
		await ref.setLatestPerFamily!({ on: true }, context);
		await until(ref.models, (now) => now.rows[0]?.model === "gpt-6.2-sol" && now.rows.length === 1, within("the switch", context));
		const after = await until(ref.settings!, (now) => now.pending.length === 0 && now.switched !== null, within("the record", context));
		assert.deepEqual(after.switched?.replacements, [{ from: "gpt-6.1-sol", to: "gpt-6.2-sol" }]);
		// 旧模型立即不再提供。
		assert.equal(await definition(made, "gpt-6.1-sol"), null);
	});
});

it("自动更换等服务连续 10 分钟没有请求，期间可以手动更换", async (t) => {
	const made = await world.make({ address: service.address, key: KEY, latestPerFamily: true });
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		for (const model of ["gpt-6.1-sol", "claude-opus-5-5"]) await ref.setEnabled!({ model: id(model), enabled: true }, context);
		await account(world, made, (each) => each.authorize({}, context));
		service.models.push({ id: "gpt-6.2-sol", owned_by: "openai" });
		await ref.refreshModels!({}, context);
		await until(ref.settings!, (now) => now.pending.length === 1, within("the waiting switch", context));
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.ok(ref.models.value.rows.some(({ model }) => model === "gpt-6.1-sol"), "有请求时不换");
		await ref.applyLatest!(context);
		await until(ref.models, (now) => now.rows.some(({ model }) => model === "gpt-6.2-sol"), within("the switch now", context));

		// 空闲够久后，下一次刷新直接更换。
		const real = Date.now;
		t.mock.method(Date, "now", () => real() + 11 * 60 * 1000);
		service.models.push({ id: "claude-opus-5-6", owned_by: "anthropic" });
		await ref.refreshModels!({}, context);
		await until(ref.models, (now) => now.rows.some(({ model }) => model === "claude-opus-5-6") && now.rows.length === 2, within("the automatic switch", context));
	});
});

it("每 4 小时自动刷新，失败后 15 分钟再试", async (t) => {
	const made = await world.make({ address: service.address, key: KEY });
	const real = Date.now;
	const minutes = (count: number) => t.mock.method(Date, "now", () => real() + count * 60 * 1000);
	await world.use(made, async (ref) => {
		// 每次改设置都会重新安排定时刷新，用它代替等待。
		let enabled = false;
		const nudge = async () => {
			const before = service.requests.length;
			enabled = !enabled;
			await ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled }, context);
			await new Promise((resolve) => setTimeout(resolve, 150));
			return service.requests.length > before;
		};
		await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		minutes(3 * 60);
		assert.equal(await nudge(), false, "还没到 4 小时");
		service.answer = (_request, response) => {
			json(response, 500, {});
			return true;
		};
		minutes(4 * 60 + 1);
		assert.equal(await nudge(), true, "到了 4 小时");
		await until(ref.settings!, (now) => now.problem?.message.key === "refreshHttp", within("the failure", context));
		minutes(4 * 60 + 10);
		assert.equal(await nudge(), false, "失败后不到 15 分钟");
		service.answer = undefined;
		minutes(4 * 60 + 17);
		assert.equal(await nudge(), true, "失败后过了 15 分钟");
		await until(ref.settings!, (now) => now.problem === null, within("the recovery", context));
	});
});

it("还没有 models.dev 数据时不更换", async () => {
	await world.close();
	world = await serviceWorld(null);
	const made = await world.make({ address: service.address, key: KEY });
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		await ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled: true }, context);
		service.models.push({ id: "gpt-6.2-sol", owned_by: "openai" });
		await ref.refreshModels!({}, context);
		await ref.setLatestPerFamily!({ on: true }, context);
		await until(ref.catalog!, (now) => now.length === 3, within("the catalog", context));
		assert.deepEqual(ref.settings!.value.pending, []);
		assert.equal(ref.models.value.rows[0]?.model, "gpt-6.1-sol");
	});
});

it("没有配置权限的人看不到地址和未启用的模型", async () => {
	const made = await world.make({ address: service.address, key: KEY });
	const bob = await world.k.person("Bob");
	await world.k.holding(bob, world.k.pi, made, async (ref) => {
		assert.equal(ref.settings, undefined);
		assert.equal(ref.catalog, undefined);
		assert.equal(ref.setEnabled, undefined);
		assert.equal(ref.authorize, undefined);
	});
});

async function definition(made: Parameters<typeof account>[1], model: string): Promise<Record<string, unknown> | null> {
	return account(world, made, async (each) => (await each.definition({ model: id(model) }, context)) as Record<string, unknown> | null);
}

/** 拒绝时给人看的文字的键。 */
function messageKey(error: unknown): string | undefined {
	return (error as { details?: { message?: { key?: string } } }).details?.message?.key;
}

async function eventually(done: () => boolean): Promise<void> {
	while (!done()) await new Promise((resolve) => setTimeout(resolve, 20));
}
