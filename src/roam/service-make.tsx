// 新建服务的表单：地址、密钥、“每系最新”开关。密钥走 Roam 的登录表单，页面只拿到一次性的编号。

import type { InputOf } from "@earendil-works/pi-roam/v1";
import { type AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import { InputRow, type MakeProps, RowList, SwitchRow, useMakeState, useMessages } from "@earendil-works/pi-roam/v1/web";
import { SignInForm, SignInResume } from "@earendil-works/pi-roam/v1/web/auth";
import { useState } from "react";
import { parseRoot } from "../service.ts";
import { PROVIDER_NAME, ServiceKind } from "./contract.ts";
import { messages } from "./messages.ts";

export function ServiceMake({ onState, blocked, prefill }: MakeProps<InputOf<typeof ServiceKind>>) {
	const { t } = useMessages(messages);
	const [address, setAddress] = useState(prefill?.address ?? "");
	const [latestPerFamily, setLatestPerFamily] = useState(prefill?.latestPerFamily ?? true);
	const [attempt, setAttempt] = useState<AttemptId>();
	const root = parseRoot(address);
	useMakeState(
		onState,
		() => {
			if (root === undefined) return { kind: "missing", line: t("addressInvalid") };
			if (attempt === undefined) return { kind: "missing", line: t("finishKey") };
			return { kind: "ready", input: { address: root, attempt, latestPerFamily }, name: new URL(root).host };
		},
		[root, attempt, latestPerFamily, t],
	);
	return (
		<div data-endpoints-make="" inert={blocked}>
			<RowList>
				<InputRow
					data={{ "data-endpoints-address": "" }}
					description={t("addressHint")}
					label={t("address")}
					onChange={setAddress}
					placeholder="https://example.com"
					value={address}
				/>
				<SwitchRow
					checked={latestPerFamily}
					data={{ "data-endpoints-latest": "" }}
					description={t("latestHint")}
					label={t("latest")}
					onChange={setLatestPerFamily}
				/>
			</RowList>
			<SignInResume value="started-here">
				<SignInForm flow={flowOf(ServiceKind)} name={PROVIDER_NAME} onDone={setAttempt} onUndone={() => setAttempt(undefined)} press="choices" />
			</SignInResume>
		</div>
	);
}
