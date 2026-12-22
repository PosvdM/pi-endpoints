import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// Roam 插件的测试用 Roam 的测试工具和 node:test，见 package.json 的 test:roam。
		exclude: [...configDefaults.exclude, "test/roam/**"],
	},
});
