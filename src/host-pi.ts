import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { type BuiltinModel, setBuiltinCatalogSource } from "./builtin.ts";
import { loadModelsDevFile, modelsDevPath, saveModelsDevFile } from "./config.ts";
import { setModelsDevStorage } from "./modelsdev.ts";

// 导入这个文件就把 pi 的模型目录和配置目录接到共用逻辑上。Roam 插件不导入它。

setBuiltinCatalogSource(() => new Map(getBuiltinProviders().map((provider) => [provider, getBuiltinModels(provider) as BuiltinModel[]])));

setModelsDevStorage({
	load: loadModelsDevFile,
	target: () => {
		const path = modelsDevPath();
		return (file) => saveModelsDevFile(file, path);
	},
});
