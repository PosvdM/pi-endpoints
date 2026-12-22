import { type MessageData } from "@earendil-works/pi-roam/v1";
import { redactedAnswer } from "@earendil-works/pi-roam/v1/server/providers";
import { CatalogError } from "../catalog.ts";
import { messages } from "./messages.ts";
import { OutsideAddress, redactKey } from "./request-guard.ts";

/** 服务端原文最多保留的长度。 */
const DETAILS_MAX = 500;

/** 刷新目录失败的原因，写成给人看的文字。`details` 是去掉密钥后的服务端原文或网络错误。 */
export function refreshProblem(error: unknown, key: string, timeoutSeconds: number | undefined): { message: MessageData; details: string } {
	if (timeoutSeconds !== undefined) return { message: messages.message("refreshTimeout", timeoutSeconds), details: "" };
	if (error instanceof OutsideAddress) return { message: messages.message("refreshRedirect", error.origin), details: "" };
	if (error instanceof CatalogError) {
		const details = clean(error.body ?? "", key);
		const { status } = error;
		if (status === undefined || (status >= 200 && status < 300)) return { message: messages.message("refreshFormat"), details };
		return { message: messages.message(status === 401 || status === 403 ? "refreshKey" : "refreshHttp", status), details };
	}
	const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
	return { message: messages.message("refreshNetwork"), details: clean(cause instanceof Error ? cause.message : String(cause), key) };
}

/** 先去掉密钥再截断：先截断可能留下半个密钥。 */
function clean(text: string, key: string): string {
	return redactedAnswer(redactKey(text, key), "").slice(0, DETAILS_MAX);
}
