// 服务端测试的环境：真实的 things、登录和提供商插件，内存里的密钥库，临时缓存目录。

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, defineFacet, type PluginFacet, type PiRoamPrincipal, type Reference, until, uuidv7 } from "@earendil-works/pi-roam/v1";
import { type AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { CredentialSignIns } from "@earendil-works/pi-roam/v1/server/auth";
import { secretError, Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { builtInPlugin, type KindServer, kindServer, type PagePerson, pluginFacet, serveConfigFiles, standInConfig, within } from "@earendil-works/pi-roam/v1/testing";
import { setModelsDevForTest } from "../../src/modelsdev.ts";
import { ServiceAccount } from "../../src/roam/account.ts";
import { type ServiceId, ServiceKind } from "../../src/roam/contract.ts";
import { endpointsPlugin } from "../../src/roam/plugin.ts";
import endpointsServer from "../../src/roam/server.ts";

const ROOT = fileURLToPath(new URL("../../src/roam/", import.meta.url));

export type ServiceRef = Reference<typeof ServiceKind.contract>;

export interface ServiceWorld {
	readonly k: KindServer<typeof ServiceKind>;
	/** 密钥库里现存的内容，按编号。 */
	readonly secrets: Map<string, string>;
	/** 设置 `failure` 后，读密钥时抛出密钥库的这个错误；`reads` 是读过的次数。 */
	readonly vault: { failure: Parameters<typeof secretError>[0] | undefined; reads: number };
	readonly ann: PagePerson;
	/** `ann` 填写密钥，返回一次性的编号，用于新建服务。 */
	key(value: string): Promise<AttemptId>;
	/** 填写已有服务的密钥，`address` 不传时为当前地址。 */
	keyFor(ref: ServiceRef, value: string, address?: string): Promise<AttemptId>;
	make(input: { readonly address: string; readonly key: string; readonly latestPerFamily?: boolean }): Promise<ServiceId>;
	/** `ann` 持有服务时运行 `fn`，同时让它的定时刷新运行。 */
	use<T>(service: ServiceId, fn: (ref: ServiceRef) => Promise<T>): Promise<T>;
	close(): Promise<void>;
}

/**
 * `modelsDev` 是 models.dev 本地文件里的服务商，默认有一个对话模型，让“每系最新”能运行。
 * `online` 为真时允许下载 models.dev，用例要自己代替全局的 `fetch`。
 */
export async function serviceWorld(modelsDev: Record<string, Record<string, unknown>> | null = { openai: { "gpt-known": {} } }, online = false): Promise<ServiceWorld> {
	// models.dev 的数据和下载状态是模块级的，前一个用例留下的要清掉。
	setModelsDevForTest(undefined);
	const vaultState: ServiceWorld["vault"] = { failure: undefined, reads: 0 };
	const cacheDir = await mkdtemp(join(tmpdir(), "pi-endpoints-roam-"));
	if (modelsDev !== null) {
		await mkdir(join(cacheDir, "pi-endpoints"));
		const now = Date.now();
		await writeFile(join(cacheDir, "pi-endpoints", "modelsdev.json"), JSON.stringify({ version: 1, fetchedAt: now, checkedAt: now, providers: modelsDev }));
	}
	const secrets = new Map<string, string>();
	let k: KindServer<typeof ServiceKind>;
	const runtime: PluginFacet<PiRoamPrincipal> = {
		name: "pi.server",
		facet: defineFacet((host) => {
			serveConfigFiles(host);
			host.serve(ServerRuntime, {
				compose: () =>
					({
						machine: { user: "ann", hostname: "test" },
						home: "/",
						config: standInConfig(),
						cacheDir,
						modelCatalogOrigin: online ? "http://127.0.0.1:9" : null,
						runner: async () => undefined,
						get host() {
							return k?.host;
						},
					}) as unknown as ServerRuntime,
			});
		}),
	};
	const vault: PluginFacet<PiRoamPrincipal> = {
		name: "pi.secrets",
		facet: defineFacet((host) => {
			const unused = async () => {
				throw new Error("not used here");
			};
			host.serve(Secrets, () => ({
				put: async ({ thing, value }) => {
					const token = uuidv7();
					secrets.set(`${thing} ${token}`, new TextDecoder().decode(value));
					return token;
				},
				get: async ({ thing, token }) => {
					vaultState.reads++;
					if (vaultState.failure !== undefined) throw secretError(vaultState.failure);
					const value = secrets.get(`${thing} ${token}`);
					if (value === undefined) throw secretError("item-missing");
					return new TextEncoder().encode(value);
				},
				replace: unused,
				remove: async ({ thing, token }) => {
					secrets.delete(`${thing} ${token}`);
					return null;
				},
				keepOnly: async ({ thing, tokens = [] }) => {
					for (const key of secrets.keys()) if (key.startsWith(`${thing} `) && !tokens.includes(key.slice(thing.length + 1))) secrets.delete(key);
					return null;
				},
				seal: unused,
				unseal: unused,
				stageRecoveryKey: unused,
				unstageRecoveryKey: unused,
			}));
		}),
	};
	const beside = [runtime, vault, await pluginFacet(builtInPlugin("auth"), "server", context), await pluginFacet(builtInPlugin("providers"), "server", context)];
	k = await kindServer({ name: endpointsPlugin.name, root: ROOT, server: endpointsServer }, ServiceKind, context, beside);
	const ann = await k.person("Ann");

	/** 回答正在等待的密钥问题，等流程结束。 */
	const answer = (attempt: AttemptId, value: string) =>
		k.host.root(async (ctx) => {
			const signIns = await ctx.get(CredentialSignIns, { person: ann.person });
			const asked = await until(signIns.attempt, (now) => now?.attempt === attempt && now.status === "working" && now.prompt !== null, within("the key's question", ctx));
			if (asked?.status !== "working" || asked.prompt === null) throw new Error("no question");
			await signIns.answer({ prompt: asked.prompt.prompt, value }, ctx);
			await until(signIns.attempt, (now) => now?.attempt === attempt && now.status === "done", within("the key taken", ctx));
			return attempt;
		}, context);
	const key = async (value: string) => {
		const attempt = await k.host.root(
			async (ctx) => (await ctx.get(CredentialSignIns, { person: ann.person })).start({ flow: flowOf(ServiceKind), method: "api_key" }, ctx),
			context,
		);
		return answer(attempt, value);
	};
	return {
		k,
		secrets,
		vault: vaultState,
		ann,
		key,
		keyFor: async (ref, value, address) => answer(await ref.startSignIn!(address === undefined ? {} : { address }, context), value),
		make: async ({ address, key: value, latestPerFamily = false }) =>
			(await k.things.make(
				{ kind: ServiceKind.name, name: "Test", workspace: k.pi, input: { address, attempt: await key(value), latestPerFamily }, by: { kind: "person", person: ann.person } },
				context,
			)) as ServiceId,
		use: (service, fn) => k.holding(ann, k.pi, service, async (ref) => fn(ref as unknown as ServiceRef)),
		close: async () => {
			await k.close();
			await rm(cacheDir, { recursive: true, force: true });
		},
	};
}

/** 以服务端的身份读服务的状态。 */
export function account<T>(world: ServiceWorld, service: ServiceId, fn: (ref: Reference<typeof ServiceAccount>) => Promise<T>): Promise<T> {
	return world.k.host.root(async (ctx) => fn(await ctx.get(ServiceAccount, { service })), context);
}
