import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** 读 JSON 文件，不存在时返回 `fallback`，读不了时抛出带路径的错误。 */
export function readJson<T>(path: string, fallback: T): T {
	if (!existsSync(path)) return fallback;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch (error) {
		throw new Error(`无法读取 ${path}：${error instanceof Error ? error.message : String(error)}`);
	}
}

/** 先写临时文件再改名，避免写到一半时崩溃留下损坏的文件。 */
export function writeJson(path: string, value: unknown, options: { secret?: boolean; compact?: boolean } = {}): void {
	const { secret = false, compact = false } = options;
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(value, null, compact ? undefined : "\t")}\n`, secret ? { mode: 0o600 } : undefined);
	renameSync(tmp, path);
	if (secret && process.platform !== "win32") chmodSync(path, 0o600);
}
