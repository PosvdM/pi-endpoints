// 服务这一种提供商在服务端的行为：目录、启用、密钥和地址。

import assert from "node:assert/strict";
import { afterEach, beforeEach, it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { BUILT_IN_PROVIDERS, type ModelId, type ProviderId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { within } from "@earendil-works/pi-roam/v1/testing";
import { usesBuiltinProvider } from "../../src/builtin.ts";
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

it("第一次读不到目录时仍能添加图像模型，错误提示不含地址", async () => {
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
		await ref.setImageModel!({ model: "paint", enabled: true }, context);
		await until(ref.info, (now) => now.catalog.kind === "listed", within("the image model", context));
		assert.equal((await definition(made, "paint"))?.type, "image");
		assert.equal(ref.settings!.value.problem?.message.key, "refreshFormat");
		await ref.setImageModel!({ model: "paint", enabled: false }, context);
		await until(ref.info, (now) => now.catalog.kind === "failed", within("the failure again", context));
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
			assert.deepEqual([problem?.message.key, problem?.message.params ?? []], ["refreshRedirect", []]);
			assert.equal(problem?.details, other.address);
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

it("会话能单独列出和读取图像模型，刷新、重载后仍保留，删除后不能再取定义", async () => {
	const made = await world.make({ address: service.address, key: KEY });
	const provider = made as string as ProviderId;
	const model = id("codex/gpt-image");
	await world.use(made, async (ref) => {
		assert.deepEqual(ref.settings!.value.imageModels, []);
		for (const name of ["   ", "a\nb"]) {
			await assert.rejects(ref.setImageModel!({ model: name, enabled: true }, context), (error) => messageKey(error) === "imageIdInvalid");
		}
		for (const name of [`  ${model}  `, "other/paint", model]) await ref.setImageModel!({ model: name, enabled: true }, context);
		await ref.refreshModels!({}, context);
	});
	await world.k.reload();
	await world.use(made, async (ref) => {
		assert.deepEqual(ref.settings!.value.imageModels, [model, "other/paint"]);
		assert.deepEqual(ref.models.value.rows, []);
		await world.k.host.root(async (ctx) => {
			const models = await ctx.get(SessionModels, { workspace: world.k.pi, agents: "new" });
			await until(models.complete, Boolean, within("the session's models", ctx));
			const [row] = await models.typed!({ type: "image" }, ctx);
			assert.equal(row?.provider, provider);
			assert.deepEqual(row.models, [model, "other/paint"].map((name) => ({ type: "image", model: name, name, input: ["text", "image"], output: ["image"] })));
			assert.deepEqual(await models.typed!({ type: "classifier" }, ctx), []);
			const found = await models.definition!({ provider, model }, ctx) as Record<string, unknown>;
			assert.equal(found.type, "image");
			assert.equal(found.id, model);
			assert.equal(found.api, "pi-endpoints-images");
			assert.equal(found.baseUrl, service.address);
			assert.ok(!JSON.stringify(found).includes(KEY));
			await ref.setImageModel!({ model, enabled: false }, ctx);
			await assert.rejects(models.definition!({ provider, model }, ctx));
			assert.deepEqual((await models.typed!({ type: "image" }, ctx))[0]?.models.map((m) => m.model), ["other/paint"]);
		}, context);
	});
});

it("图像 ID 不用于对话或自动换版，删除后恢复对话候选", async () => {
	const made = await world.make({ address: service.address, key: KEY });
	const old = id("gpt-6.1-sol");
	const next = id("gpt-6.2-sol");
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		await ref.setEnabled!({ model: old, enabled: true }, context);
		await assert.rejects(ref.setImageModel!({ model: old, enabled: true }, context), (error) => messageKey(error) === "chatIdInUse");
		await ref.setImageModel!({ model: next, enabled: true }, context);
		service.models.push({ id: next, owned_by: "openai" });
		await ref.refreshModels!({}, context);
		await ref.applyLatest!(context);
		assert.deepEqual(ref.models.value.rows.map((row) => row.model), [old]);
		assert.ok(!ref.catalog!.value.some((row) => row.model === next));
		await assert.rejects(ref.setEnabled!({ model: next, enabled: true }, context));
		assert.equal((await definition(made, next))?.type, "image");
		await ref.setImageModel!({ model: next, enabled: false }, context);
		await ref.applyLatest!(context);
		await until(ref.models, (now) => now.rows[0]?.model === next, within("the switch", context));
	});
});

it("同时添加同 ID 的对话模型和图像模型时只允许一种", async () => {
	const made = await world.make({ address: service.address, key: KEY });
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		const model = id("gpt-6.1-sol");
		const results = await Promise.allSettled([
			ref.setImageModel!({ model, enabled: true }, context),
			ref.setEnabled!({ model, enabled: true }, context),
		]);
		assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
		assert.equal(ref.settings!.value.imageModels.length + ref.models.value.rows.length, 1);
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
		assert.equal(ref.setImageModel, undefined);
		assert.equal(ref.authorize, undefined);
	});
});

const MINUTE = 60 * 1000;

/** 把时钟拨到现在之后 `minutes` 分钟。定时检查仍按真实时间等待，要再调用一次方法让它重新安排。 */
function clock(t: TestContext): (minutes: number) => void {
	const real = Date.now;
	return (minutes) => void t.mock.method(Date, "now", () => real() + minutes * MINUTE);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

it("启用旧版后，连续 10 分钟没有请求就更换，期间的请求会重新计时", async (t) => {
	service.models = [{ id: "gpt-6.1-sol", owned_by: "openai" }, { id: "gpt-6.2-sol", owned_by: "openai" }];
	const made = await world.make({ address: service.address, key: KEY, latestPerFamily: true });
	const at = clock(t);
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		await settle();
		const enable = () => ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled: true }, context);
		const offeredNow = async () => {
			await enable();
			await settle();
			return ref.models.value.rows.map(({ model }) => model);
		};
		// 服务已经空闲很久，刚启用的旧版也不立即更换。
		at(30);
		assert.deepEqual(await offeredNow(), ["gpt-6.1-sol"]);
		assert.deepEqual(ref.settings!.value.pending, [{ from: "gpt-6.1-sol", to: "gpt-6.2-sol" }]);
		at(39);
		assert.deepEqual(await offeredNow(), ["gpt-6.1-sol"], "不到 10 分钟");
		await account(world, made, (each) => each.authorize({}, context));
		at(41);
		assert.deepEqual(await offeredNow(), ["gpt-6.1-sol"], "2 分钟前有请求");
		at(50);
		const requests = service.requests.length;
		await enable();
		await until(ref.models, (now) => now.rows[0]?.model === "gpt-6.2-sol", within("the switch", context));
		assert.equal(service.requests.length, requests, "不靠刷新目录触发");
	});
});

/** 代替全局的 `fetch`：models.dev 的请求交给 `answer`，其余照常发送。返回收到的次数。 */
function modelsDevFetch(t: TestContext, answer: (signal: AbortSignal) => Promise<Response>): () => number {
	const real = globalThis.fetch;
	let count = 0;
	t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		if (!String(input).startsWith("https://models.dev/")) return real(input, init);
		count++;
		return answer(init!.signal!);
	});
	return () => count;
}

const MODELS_DEV = { openai: { models: { "gpt-known": { type: "chat" } } } };

it("models.dev 没有响应时，换地址和换密钥照常立即刷新；下载失败时说明原因，之后重试", async (t) => {
	await world.close();
	world = await serviceWorld(null, true);
	const next = await fakeService([{ id: "gpt-6.1-sol", owned_by: "openai" }, { id: "gpt-6.2-sol", owned_by: "openai" }]);
	const waiting = Promise.withResolvers<Response>();
	let answer = () => waiting.promise;
	const downloads = modelsDevFetch(t, () => answer());
	const at = clock(t);
	try {
		const made = await world.make({ address: service.address, key: KEY, latestPerFamily: true });
		await world.use(made, async (ref) => {
			await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
			await eventually(() => downloads() === 1);
			const before = service.requests.length;
			await ref.signInAgain!({ attempt: await world.keyFor(ref, "sk-second-987654") }, context);
			await eventually(() => service.requests.length > before);
			await ref.setAddress!({ address: next.address, attempt: await world.keyFor(ref, "sk-new-address-1", next.address) }, context);
			await until(ref.catalog!, (now) => now.some(({ model }) => model === "gpt-6.2-sol"), within("the new address's catalog", context));
			assert.equal(downloads(), 1, "下载还没有结束");
			await ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled: true }, context);

			waiting.reject(new Error("no network"));
			await until(ref.settings!, (now) => now.modelsDevFailed, within("the failed download", context));
			assert.deepEqual(ref.settings!.value.pending, []);
			// 等重试的时间记下后再拨时钟。
			await settle();

			answer = async () => Response.json(MODELS_DEV);
			at(32);
			await ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled: true }, context);
			await until(ref.settings!, (now) => !now.modelsDevFailed, within("the retried download", context));
			await until(ref.models, (now) => now.rows[0]?.model === "gpt-6.2-sol", within("the switch", context));
			assert.equal(downloads(), 2);
		});
	} finally {
		waiting.reject(new Error("over"));
		await next.close();
	}
});

/** 一直没有响应的 models.dev 请求，只在请求被中止时结束，记下每个请求的信号。 */
function hanging(): { readonly signals: AbortSignal[]; answer(signal: AbortSignal): Promise<Response> } {
	const signals: AbortSignal[] = [];
	return {
		signals,
		answer: (signal) => {
			signals.push(signal);
			return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
		},
	};
}

it("下载 models.dev 时停止服务器，不等下载结束", async (t) => {
	await world.close();
	world = await serviceWorld(null, true);
	const { signals, answer } = hanging();
	modelsDevFetch(t, answer);
	const made = await world.make({ address: service.address, key: KEY, latestPerFamily: true });
	await world.use(made, () => eventually(() => signals.length === 1));
	const from = performance.now();
	await world.close();
	assert.ok(performance.now() - from < 3000, `用了 ${Math.round(performance.now() - from)} 毫秒`);
	assert.ok(signals[0]!.aborted);
	world = await serviceWorld();
});

it("下载 models.dev 时重载插件，不等下载结束，重载后重新下载", async (t) => {
	await world.close();
	world = await serviceWorld(null, true);
	const { signals, answer } = hanging();
	let respond: (signal: AbortSignal) => Promise<Response> = answer;
	const downloads = modelsDevFetch(t, (signal) => respond(signal));
	service.models.push({ id: "gpt-6.2-sol", owned_by: "openai" });
	const made = await world.make({ address: service.address, key: KEY });
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 3, within("the catalog", context));
		await ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled: true }, context);
		await eventually(() => signals.length === 1);
		respond = async () => Response.json(MODELS_DEV);
		const from = performance.now();
		await world.k.reload();
		await eventually(() => signals[0]!.aborted);
		assert.ok(performance.now() - from < 3000, `用了 ${Math.round(performance.now() - from)} 毫秒`);
	});
	// 中止不算下载失败，不用等 30 分钟。
	await world.use(made, async (ref) => {
		const { modelsDevFailed } = await until(ref.settings!, (now) => now.pending.length === 1, within("the newer version", context));
		assert.equal(modelsDevFailed, false);
		assert.equal(downloads(), 2);
	});
});

it("两个服务共用一次下载，一个结束时另一个照常得到结果", async (t) => {
	await world.close();
	world = await serviceWorld(null, true);
	const waiting = Promise.withResolvers<Response>();
	const signals: AbortSignal[] = [];
	const downloads = modelsDevFetch(t, (signal) => {
		signals.push(signal);
		return waiting.promise;
	});
	service.models.push({ id: "gpt-6.2-sol", owned_by: "openai" });
	const first = await world.make({ address: service.address, key: KEY });
	const second = await world.make({ address: service.address, key: KEY });
	await world.use(second, async (ref) => {
		await world.use(first, async (other) => {
			await until(other.catalog!, (now) => now.length === 3, within("the first catalog", context));
			await other.setEnabled!({ model: id("gpt-6.1-sol"), enabled: true }, context);
			await eventually(() => downloads() === 1);
		});
		await until(ref.catalog!, (now) => now.length === 3, within("the second catalog", context));
		await ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled: true }, context);
		await settle();
		assert.ok(!signals[0]!.aborted);
		waiting.resolve(Response.json(MODELS_DEV));
		await until(ref.settings!, (now) => now.pending.length === 1, within("the newer version", context));
		assert.equal(downloads(), 1);
	});
});

it("“每系最新”关闭时，可能有新版才下载 models.dev，之后提示新版", async (t) => {
	await world.close();
	world = await serviceWorld(null, true);
	const downloads = modelsDevFetch(t, async () => Response.json(MODELS_DEV));
	// 参数都能从 pi-ai 自带目录取得，不需要 models.dev 补。
	service.models = [{ id: "claude-opus-5", owned_by: "anthropic" }, { id: "claude-opus-5-5", owned_by: "anthropic" }];
	const made = await world.make({ address: service.address, key: KEY });
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		await ref.setEnabled!({ model: id("claude-opus-5-5"), enabled: true }, context);
		await settle();
		assert.equal(downloads(), 0);
		await ref.setEnabled!({ model: id("claude-opus-5"), enabled: true }, context);
		const { pending } = await until(ref.settings!, (now) => now.pending.length > 0, within("the newer version", context));
		assert.deepEqual(pending, [{ from: "claude-opus-5", to: "claude-opus-5-5" }]);
		assert.equal(downloads(), 1);
	});
});

it("跳转到登录页时，没有配置权限的人看不到服务地址", async () => {
	service.answer = (_request, response) => {
		response.writeHead(302, { location: "/login" });
		response.end();
		return true;
	};
	const made = await world.make({ address: service.address, key: KEY });
	const bob = await world.k.person("Bob");
	const { host } = new URL(service.address);
	await world.use(made, async (ref) => {
		const { problem } = await until(ref.settings!, (now) => now.problem !== null, within("the refusal", context));
		assert.equal(problem?.details, service.address, "有配置权限的人看得到详细原因");
		await assert.rejects(ref.refreshModels!({}, context), (error: Error) => {
			assert.equal(messageKey(error), "refreshRedirect");
			return !JSON.stringify(error, Object.getOwnPropertyNames(error)).includes(host);
		});
		await world.k.holding(bob, world.k.pi, made, async (seen) => {
			const info = await until(seen.info, (now) => now.catalog.kind === "failed", within("the failure", context));
			assert.ok(!JSON.stringify(info).includes(host));
		});
	});
});

it("密钥丢失或损坏时要求重新填写，暂停定时刷新，重新填写后恢复", async (t) => {
	const made = await world.make({ address: service.address, key: KEY });
	const at = clock(t);
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		assert.equal(ref.info.value.status, "signedIn");
		world.secrets.clear();
		await assert.rejects(account(world, made, (each) => each.authorize({}, context)), (error) => messageKey(error) === "keyUnreadable");
		await until(ref.info, (now) => now.status === "signInAgain", within("the lost key", context));
		await until(ref.settings!, (now) => now.problem?.message.key === "keyUnreadable", within("the reason", context));
		const { reads } = world.vault;
		at(5 * 60);
		await ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled: true }, context);
		await settle();
		assert.equal(world.vault.reads, reads, "定时刷新已暂停");

		const before = service.requests.length;
		await ref.signInAgain!({ attempt: await world.keyFor(ref, "sk-second-987654") }, context);
		await until(ref.info, (now) => now.status === "signedIn", within("the new key", context));
		await eventually(() => service.requests.length > before);
		await until(ref.settings!, (now) => now.problem === null, within("the recovery", context));

		// 内容损坏和丢失一样；密钥库恢复后，下一次请求就能用。
		world.vault.failure = "item-unreadable";
		await assert.rejects(ref.refreshModels!({}, context), (error) => messageKey(error) === "keyUnreadable");
		await until(ref.info, (now) => now.status === "signInAgain", within("the damaged key", context));
		world.vault.failure = undefined;
		await account(world, made, (each) => each.authorize({}, context));
		await until(ref.info, (now) => now.status === "signedIn", within("the key read again", context));
	});
});

it("密钥库的临时故障不要求重新填写；目录没到期时手动刷新失败，也在 15 分钟后重试", async (t) => {
	const made = await world.make({ address: service.address, key: KEY });
	const at = clock(t);
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 2, within("the catalog", context));
		world.vault.failure = "vault-failed";
		await assert.rejects(ref.refreshModels!({}, context), (error) => messageKey(error) === "vaultFailed");
		await until(ref.settings!, (now) => now.problem?.message.key === "vaultFailed", within("the failure", context));
		assert.equal(ref.info.value.status, "signedIn");
		world.vault.failure = undefined;
		const before = service.requests.length;
		at(14);
		await ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled: true }, context);
		await settle();
		assert.equal(service.requests.length, before, "不到 15 分钟");
		at(16);
		await ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled: false }, context);
		await until(ref.settings!, (now) => now.problem === null, within("the retry", context));
	});
});

it("目录里重复的模型只列一次，缺的参数用后面的补", async () => {
	service.models = [
		{ id: "gpt-6.1-sol", owned_by: "openai", context_window: 200000 },
		{ id: "claude-opus-5-5", owned_by: "anthropic" },
		{ id: "gpt-6.1-sol", owned_by: "openai", context_window: 400000, max_output_tokens: 64000 },
	];
	const made = await world.make({ address: service.address, key: KEY });
	await world.use(made, async (ref) => {
		const rows = await until(ref.catalog!, (now) => now.length > 0, within("the catalog", context));
		assert.deepEqual(rows.map((row) => [row.model, row.contextWindow, row.maxTokens]).slice(0, 1), [["gpt-6.1-sol", 200000, 64000]]);
		assert.deepEqual(rows.map((row) => row.model), ["gpt-6.1-sol", "claude-opus-5-5"]);
		await ref.setEnabled!({ model: id("gpt-6.1-sol"), enabled: true }, context);
		const { rows: models } = await until(ref.models, (now) => now.rows.length > 0, within("the enabled model", context));
		assert.equal(models.length, 1);
	});
});

it("服务端原文先去掉密钥再截断，不留下半个密钥", async () => {
	const long = `sk-${"abcdefgh".repeat(120)}`;
	service.answer = (_request, response) => {
		// 第三份密钥跨过 2000 个字符的截断处。
		json(response, 500, { error: `${long} ${long} ${long}` });
		return true;
	};
	const made = await world.make({ address: service.address, key: long });
	await world.use(made, async (ref) => {
		const { problem } = await until(ref.settings!, (now) => now.problem !== null, within("the failure", context));
		assert.match(problem?.details ?? "", /\[redacted\] \[redacted\] \[redacted\]/);
		assert.doesNotMatch(problem?.details ?? "", /abcdefgh/);
	});
});

it("Claude 的定义带缓存时长，自带目录里没有的按 Anthropic 的 5 分钟和 1 小时", async () => {
	service.models = [
		{ id: "claude/claude-opus-5-6", owned_by: "anthropic" },
		{ id: "claude-opus-99", owned_by: "anthropic" },
		{ id: "claude-relayed", native_endpoints: ["/v1/chat/completions"] },
		{ id: "gpt-6.1-sol", owned_by: "openai" },
	];
	const made = await world.make({ address: service.address, key: KEY });
	await world.use(made, async (ref) => {
		await until(ref.catalog!, (now) => now.length === 4, within("the catalog", context));
		const found: Record<string, unknown> = {};
		for (const { id: model } of service.models as { id: string }[]) {
			await ref.setEnabled!({ model: id(model), enabled: true }, context);
			found[model] = (await definition(made, model))?.promptCache;
		}
		const cache = { short: 300, long: 3600 };
		assert.deepEqual(found, { "claude/claude-opus-5-6": cache, "claude-opus-99": cache, "claude-relayed": undefined, "gpt-6.1-sol": undefined });
	});
});

// 自带目录增加服务商时这里会失败：订阅套餐和转卖商加进 `builtin.ts` 的名单，直营服务商加进下面的列表。
it("只用直营服务商的自带目录", () => {
	const direct = BUILT_IN_PROVIDERS.map(({ providerType }) => providerType as string).filter(usesBuiltinProvider);
	assert.deepEqual(direct, [
		"ant-ling", "anthropic", "deepseek", "google", "meta", "minimax", "minimax-cn", "mistral", "moonshotai", "moonshotai-cn",
		"openai", "openai-codex", "typesafe", "xai", "xiaomi", "zai",
	]);
	for (const plan of ["qwen-token-plan-individual-cn", "other-token-plan-eu", "glm-coding-plan", "google-ai-ultra"]) assert.ok(!usesBuiltinProvider(plan), plan);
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
