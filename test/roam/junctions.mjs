// Roam 的测试服务器用目录符号链接把被测插件放进插件目录。Windows 上没有开启开发者模式时不能建符号链接，改用目录联接。
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

if (process.platform === "win32") {
	const { symlink } = fs.promises;
	const { symlinkSync } = fs;
	const junction = (type) => (type === "file" ? type : "junction");
	fs.promises.symlink = (target, path, type) => symlink(target, path, junction(type));
	fs.symlinkSync = (target, path, type) => symlinkSync(target, path, junction(type));
	syncBuiltinESMExports();
}
