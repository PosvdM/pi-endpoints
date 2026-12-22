import { type MessageData } from "@earendil-works/pi-roam/v1";
import { redactedAnswer } from "@earendil-works/pi-roam/v1/server/providers";
import { CatalogError } from "../catalog.ts";
import { messages } from "./messages.ts";
import { OutsideAddress, redactKey } from "./request-guard.ts";

/** 服务端原文最多保留的长度。 */
const DETAILS_MAX = 500;

/**
 * 刷新目录失败的原因，写成给人看的文字。`message` 会显示给没有“配置”权限的人，不能含服务地址；
 * 地址、去掉密钥后的服务端原文和网络错误只放在 `details` 里。
 */
export function refreshProblem(error: unknown, key: string, timeoutSeconds: number | undefined): { message: MessageData; details: string } {
	if (timeoutSeconds !== undefined) return { message: messages.message("refreshTimeout", timeoutSeconds), details: "" };
	if (error instanceof OutsideAddress) return { message: messages.message("refreshRedirect"), details: clean(error.origin, key) };
	if (error instanceof CatalogError) {
		const details = clean(error.body ?? "", key);
		const { status } = error;
		if (status === undefined || (status >= 200 && status < 300)) return { message: messages.message("refreshFormat"), details };
		return { message: messages.message(status === 401 || status === 403 ? "refreshKey" : "refreshHttp", status), details };
	}
	const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
	return { message: messages.message("refreshNetwork"), details: clean(cause instanceof Error ? cause.message : String(cause), key) };
}

/** 先去掉密钥再截断：截断后可能只剩半个密钥，无法识别。 */
function clean(text: string, key: string): string {
	return withoutKey(text, key).slice(0, DETAILS_MAX);
}

/** 去掉服务端原文里的密钥和授权头。 */
export function withoutKey(text: string, key: string): string {
	return redactedAnswer(redactKey(text, key), "");
}
