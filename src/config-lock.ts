import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { lockPath } from "./config.ts";

/** 持锁期间只有同步的文件读写，正常在几十毫秒内完成。锁文件超过这么久没有释放，说明持有它的进程已经崩溃。 */
const STALE_MS = 5_000;
/** 等锁的上限，比 `STALE_MS` 长，崩溃留下的锁会先被清掉。 */
const WAIT_MS = 8_000;
const RETRY_MS = 20;

let held = false;

/**
 * 持有跨进程的锁执行 `action`，多个 pi 对配置、密钥、目录缓存和状态文件的“读、改、写”因此一个接一个进行。
 * `action` 必须是同步的：等锁会阻塞当前进程，不能在持锁时等网络。可以嵌套调用。
 * 等不到锁或建不了锁文件时抛出错误，不执行 `action`。
 */
export function withConfigLock<T>(action: () => T): T {
	if (held) return action();
	const release = acquire(lockPath());
	held = true;
	try {
		return action();
	} finally {
		held = false;
		release();
	}
}

function acquire(path: string): () => void {
	mkdirSync(dirname(path), { recursive: true });
	const token = `${process.pid} ${randomUUID()}`;
	const deadline = performance.now() + WAIT_MS;
	while (!create(path, token)) {
		if (performance.now() >= deadline) throw new Error(`另一个 pi 正在修改配置，等了 ${WAIT_MS / 1000} 秒仍未完成。请重试`);
		if (!isStale(path) || !removeStale(path)) sleep(RETRY_MS);
	}
	return () => {
		// 释放失败时不影响已经完成的修改，锁文件过期后由下一个等锁的进程清掉。
		try {
			if (readFileSync(path, "utf8") === token) rmSync(path, { force: true });
		} catch {}
	};
}

/** 独占创建文件，已经存在时返回假。 */
function create(path: string, content: string): boolean {
	let file: number;
	try {
		file = openSync(path, "wx");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EEXIST") return false;
		// Windows 上，刚删除、句柄还没关闭的文件会报这两个错误，按锁还被占用处理。
		if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) return false;
		throw error;
	}
	try {
		writeSync(file, content);
	} catch (error) {
		closeSync(file);
		rmSync(path, { force: true });
		throw error;
	}
	closeSync(file);
	return true;
}

function isStale(path: string): boolean {
	try {
		// 取绝对值：时钟回拨后，修改时间可能在将来。
		return Math.abs(Date.now() - statSync(path).mtimeMs) > STALE_MS;
	} catch {
		return false;
	}
}

/**
 * 清掉过期的锁文件，返回清掉了没有，没有时由调用方稍后再试。几个进程可能同时发现它过期，直接删除会误删别的进程刚建好的新锁，
 * 所以先独占创建 `.break` 文件，再检查一次，仍然过期才删除。
 */
function removeStale(path: string): boolean {
	const guard = `${path}.break`;
	if (!create(guard, "")) return isStale(guard) && remove(guard);
	try {
		return isStale(path) && remove(path);
	} finally {
		remove(guard);
	}
}

/** 删除文件，返回是否成功。Windows 上文件被杀毒软件等短暂占用时会失败。 */
function remove(path: string): boolean {
	try {
		rmSync(path, { force: true });
		return true;
	} catch {
		return false;
	}
}

/** 同步等待。 */
function sleep(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
