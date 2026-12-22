// 页面：新建表单、状态行和设置页。

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CloudIcon, PluginTexts, thingPage } from "@earendil-works/pi-roam/v1/web";
import { ServiceKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { endpointsPlugin } from "./plugin.ts";
import { ServiceMake } from "./service-make.tsx";
import { SETTINGS_READ, ServiceSettingsPart, ServiceStatus, STATUS_READ } from "./service-settings.tsx";

export default defineFacet((_host, self) => {
	thingPage(self, ServiceKind, {
		title: messages.message("kindTitle"),
		icon: CloudIcon,
		views: [],
		configuration: true,
		make: { component: ServiceMake },
		status: { component: ServiceStatus, read: STATUS_READ },
		settings: { component: ServiceSettingsPart, read: SETTINGS_READ },
	});
	self.contribute(Translations, messages.translations);
	self.contribute(PluginTexts, [
		{
			locale: "zh-Hans",
			plugins: {
				[endpointsPlugin.name]: {
					description: "通过你自己的 API 服务（CLIProxyAPI、Magpie、new-api 类中转站等）使用模型：目录、协议和参数取自服务，自行选择启用哪些模型。",
				},
			},
		},
	]);
});
