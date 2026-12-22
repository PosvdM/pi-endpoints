// Roam 对每个模型提供商的约定，用官方的用例检查。

import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { ids, modelProviderCases, within } from "@earendil-works/pi-roam/v1/testing";
import { ServiceKind } from "../../src/roam/contract.ts";
import { fakeService } from "./fake-service.ts";
import { serviceWorld } from "./service-world.ts";

modelProviderCases("pi-endpoints service", async (t) => {
	const service = await fakeService([{ id: "b-model" }, { id: "gpt-6.1-sol", owned_by: "openai" }, { id: "a-model" }]);
	const world = await serviceWorld();
	t.after(async () => {
		await world.close();
		await service.close();
	});
	const { k, ann } = world;
	const provider = await world.make({ address: service.address, key: "sk-test-0123456789" });
	await world.use(provider, async (ref) => {
		const rows = await until(ref.catalog!, (now) => now.length === 3, within("the catalog", context));
		for (const { model } of rows) await ref.setEnabled!({ model, enabled: true }, context);
	});
	const session = ids.session("s1");
	const place = await k.workspace(session);
	const outsider = await k.things.createPerson({ name: "Out", madeBy: { kind: "manual" } }, context);
	return {
		host: k.host,
		Kind: ServiceKind,
		workspace: place,
		provider,
		maker: ann,
		reader: await k.person("Reader"),
		outsider: { kind: "person", person: outsider, name: "Out" },
		agent: { kind: "worker", session },
	};
});
