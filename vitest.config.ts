import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// Roam 插件的测试用 Roam 的测试工具和 node:test，见 package.json 的 test:roam。
		// .worktrees/ 下是其他分支的工作树，它们的测试在各自的目录里运行。
		exclude: [...configDefaults.exclude, "test/roam/**", ".worktrees/**"],
	},
});
