import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const json = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
const manifest = json("package.json");

describe("npm 包同时是 pi 扩展和 Roam 插件", () => {
	it("plugin.json 的版本和 package.json 一致", () => {
		expect(json("src/roam/plugin.json").version).toBe(manifest.version);
	});

	it("两边的入口都在", () => {
		expect(manifest.pi.extensions).toEqual(["./src/index.ts"]);
		expect(manifest.chord.plugins).toEqual(["src/roam"]);
		expect(manifest.files).toContain("src");
	});

	it("pi 和 Roam 都是可选的 peer，安装一边不会带上另一边", () => {
		for (const name of Object.keys(manifest.peerDependencies)) {
			expect(manifest.peerDependenciesMeta[name]).toEqual({ optional: true });
			expect(manifest.dependencies).not.toHaveProperty(name);
		}
	});

	// 手动放进插件目录的包没有 node_modules，Roam 部分只能导入 Roam 提供的包、Node 自带模块和包内文件。
	it("Roam 部分运行时不导入 npm 包，也不导入 pi 的配置代码", () => {
		const provided = /^(node:|react$|@earendil-works\/(pi-roam\/v1|elanor-react$))/;
		const seen = new Set<string>();
		const outside: string[] = [];
		const visit = (file: string) => {
			if (seen.has(file)) return;
			seen.add(file);
			const source = readFileSync(file, "utf8");
			for (const [, clause, specifier] of source.matchAll(/^(?:import|export)\s+((?:type\s)?[^"';]*?from\s+)?"([^"]+)"/gm)) {
				if (clause?.startsWith("type ")) continue;
				if (specifier.startsWith(".")) visit(resolve(dirname(file), specifier));
				else if (!provided.test(specifier)) outside.push(`${file}: ${specifier}`);
			}
		};
		for (const name of readdirSync(join(root, "src/roam"))) if (/\.tsx?$/.test(name)) visit(join(root, "src/roam", name));
		expect(outside).toEqual([]);
		const names = [...seen].map((file) => file.slice(root.length).replaceAll("\\", "/"));
		expect(names).toContain("src/resolve.ts");
		expect(names).not.toContain("src/config.ts");
		expect(names).not.toContain("src/host-pi.ts");
	});
});
