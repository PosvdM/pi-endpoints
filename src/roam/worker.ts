// 会话进程：登记服务这一种提供商和它的请求代码。

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { ServiceKind } from "./contract.ts";
import { serviceProvider } from "./service-provider.ts";

export default defineFacet((_host, self) => {
	thingHarness(self, ServiceKind);
	self.contribute(ModelProviderCode, [{ kind: ServiceKind.name, load: async () => serviceProvider() }]);
});
