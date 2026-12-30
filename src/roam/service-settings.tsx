// 服务的状态行和设置页：模型开关、刷新、“每系最新”，以及更换地址和密钥。

import { Button, CodeSnippet, Stack, Text } from "@earendil-works/elanor-react";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import type { ThingId } from "@earendil-works/pi-roam/v1";
import {
	ActionRow,
	ErrorLine,
	InputRow,
	KeyIcon,
	LinkIcon,
	RowHeading,
	RowList,
	RowNote,
	RowSheet,
	SwitchRow,
	type ThingSettingsProps,
	useAction,
	useMessages,
	useMessageText,
	useWatch,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { SignInForm } from "@earendil-works/pi-roam/v1/web/auth";
import { ModelsRefreshedRow, ModelsRow, PromptCacheSettings } from "@earendil-works/pi-roam/v1/web/providers";
import { useMemo, useState } from "react";
import { parseRoot } from "../service.ts";
import { PROVIDER_NAME, type RefreshProblem, ServiceKind, type ServiceSettings } from "./contract.ts";
import { messages } from "./messages.ts";
import { ModelList } from "./model-list.tsx";

const FLOW = flowOf(ServiceKind);

export const STATUS_READ = ["info"] as const;
export const SETTINGS_READ = ["info", "models", "modelsRefreshedAt", "promptCache"] as const;

type Held = ThingSettingsProps<typeof ServiceKind, typeof SETTINGS_READ>["held"];
type Configure = NonNullable<Held["can"]["configure"]>;
type Manage = NonNullable<Held["can"]["manage"]>;

export function ServiceStatus({ held }: ThingSettingsProps<typeof ServiceKind, typeof STATUS_READ>) {
	const { t } = useMessages(messages);
	const { status } = held.data.info;
	return <Text data-endpoints-status={status}>{t(status === "signedIn" ? "statusReady" : "statusNoKey")}</Text>;
}

export function ServiceSettingsPart({ thing, held, readOnly }: ThingSettingsProps<typeof ServiceKind, typeof SETTINGS_READ>) {
	const { t } = useMessages(messages);
	const { info, models, modelsRefreshedAt, promptCache } = held.data;
	const settings = useWatch(held.can.configure?.settings);
	const catalog = useWatch(held.can.configure?.catalog);
	const configure = readOnly ? undefined : held.can.configure;
	const manage = readOnly ? undefined : held.can.manage;
	const refreshing = useAction(manage);
	const text = useMessageText();
	const problem = settings?.problem ?? null;
	// 点击刷新后的错误通常也记在 `settings.problem` 里，只显示那一份。记过的错误由 `problem` 接管，之后 `problem` 换成别的原因
	// 或者恢复，它都不再显示，直到下次点击。
	const [takenOver, setTakenOver] = useState<string>();
	const failed = refreshing.error;
	if (failed !== undefined && failed !== takenOver && problem !== null && failed === text(problem.message)) setTakenOver(failed);
	const refresh = (run: Manage["refreshModels"]) => {
		setTakenOver(undefined);
		void refreshing.run((ctx) => run({}, ctx));
	};
	return (
		<Stack align="stretch" data-endpoints-settings="" gap="small">
			<RowList>
				{catalog === undefined ? <ModelsRow models={models.rows} providerName={info.providerName} /> : null}
				<ModelsRefreshedRow
					refresh={manage === undefined ? undefined : { run: () => refresh(manage.refreshModels), pending: refreshing.pending }}
					refreshedAt={modelsRefreshedAt}
				/>
			</RowList>
			<Problem problem={problem} />
			<ErrorLine text={failed === takenOver ? undefined : failed} />
			{settings === undefined ? null : <Latest change={configure} settings={settings} />}
			{catalog === undefined ? null : (
				<>
					<RowHeading>
						{t("models")} · {t("enabledCount", catalog.filter((row) => row.enabled).length, catalog.length)}
					</RowHeading>
					<ModelList change={configure} rows={catalog} />
				</>
			)}
			{settings === undefined ? null : <ImageModels change={configure} ids={settings.imageModels} key={thing} />}
			<PromptCacheSettings promptCache={promptCache} provider={thing} set={manage?.setPromptCache} />
			{settings === undefined ? null : <Connection address={settings.address} configure={configure} manage={manage} thing={thing} />}
		</Stack>
	);
}

/** 最近一次刷新失败的原因，下次刷新成功后消失。 */
function Problem({ problem }: { readonly problem: RefreshProblem | null }) {
	const { t } = useMessages(messages);
	const text = useMessageText();
	if (problem === null) return null;
	return (
		<Stack align="stretch" data-endpoints-problem={problem.message.key} gap="xxSmall">
			<ErrorLine text={`${t("refreshFailed")} ${text(problem.message)}`} />
			{problem.details === "" ? null : <CodeSnippet>{problem.details}</CodeSnippet>}
		</Stack>
	);
}

function Latest({ settings, change }: { readonly settings: ServiceSettings; readonly change: Configure | undefined }) {
	const { t } = useMessages(messages);
	const action = useAction(change);
	const { latestPerFamily, pending, switched, modelsDevFailed } = settings;
	const listed = (changes: ServiceSettings["pending"]) => changes.map(({ from, to }) => t("change", from, to)).join(t("separator"));
	return (
		<div>
			<RowList>
				<SwitchRow
					checked={latestPerFamily}
					data={{ "data-endpoints-latest": "" }}
					description={t("latestHint")}
					disabled={action.pending}
					label={t("latest")}
					onChange={change === undefined ? undefined : (on) => void action.run((ctx) => change.setLatestPerFamily({ on }, ctx))}
				/>
				{pending.length === 0 || change === undefined ? null : (
					<ActionRow
						data={{ "data-endpoints-switch-now": "" }}
						disabled={action.pending}
						label={t("switchNow")}
						onChoose={() => void action.run((ctx) => change.applyLatest(ctx))}
					/>
				)}
			</RowList>
			{pending.length === 0 ? null : (
				<RowNote data={{ "data-endpoints-pending": "" }}>{t(latestPerFamily ? "pendingWaiting" : "pendingAvailable", listed(pending))}</RowNote>
			)}
			{latestPerFamily && modelsDevFailed ? <RowNote data={{ "data-endpoints-models-dev": "failed" }}>{t("modelsDevFailed")}</RowNote> : null}
			{switched === null ? null : <RowNote data={{ "data-endpoints-switched": "" }}>{t("switched", listed(switched.replacements), switched.at)}</RowNote>}
			<ErrorLine text={action.error} />
		</div>
	);
}

function ImageModels({ ids, change }: { readonly ids: readonly string[]; readonly change: Configure | undefined }) {
	const { t } = useMessages(messages);
	const [typed, setTyped] = useState("");
	const action = useAction(change);
	const id = typed.trim();
	const canAdd = id !== "" && !ids.includes(id) && !action.pending;
	const add = () => {
		if (change === undefined || !canAdd) return;
		void action.run((ctx) => change.setImageModel({ model: id, enabled: true }, ctx)).then((result) => {
			if (result.kind === "done") setTyped((now) => now === typed ? "" : now);
		});
	};
	if (change === undefined && ids.length === 0) return null;
	return (
		<div data-endpoints-images="">
			<RowHeading>{t("imageModels")}</RowHeading>
			<RowList>
				{ids.map((model) => (
					<ValueRow
						key={model}
						label={model}
						control={change === undefined ? undefined : (
							<Button
								aria-label={t("removeImageLabel", model)}
								disabled={action.pending}
								onClick={() => void action.run((ctx) => change.setImageModel({ model, enabled: false }, ctx))}
							>
								{t("removeImage")}
							</Button>
						)}
					/>
				))}
				{change === undefined ? null : (
					<InputRow
						label={t("imageId")}
						value={typed}
						onChange={setTyped}
						onSubmit={add}
						placeholder="codex/gpt-image"
						end={<Button disabled={!canAdd} onClick={add}>{t("addImage")}</Button>}
					/>
				)}
			</RowList>
			{change === undefined ? null : <RowNote>{t("imageHint")}</RowNote>}
			<ErrorLine text={action.error} />
		</div>
	);
}

function Connection({
	thing,
	address,
	configure,
	manage,
}: {
	readonly thing: ThingId;
	readonly address: string;
	readonly configure: Configure | undefined;
	readonly manage: Manage | undefined;
}) {
	const { t } = useMessages(messages);
	const [editing, setEditing] = useState(false);
	const action = useAction(manage);
	const forThing = useMemo(
		() =>
			configure === undefined
				? undefined
				: { thing, target: address, start: (_method: string, ctx: Parameters<Configure["startSignIn"]>[1]) => configure.startSignIn({}, ctx) },
		[configure, thing, address],
	);
	return (
		<div>
			<RowHeading>{t("connection")}</RowHeading>
			<RowList>
				<ValueRow
					data={{ "data-endpoints-current-address": address }}
					Icon={LinkIcon}
					label={t("address")}
					onChoose={configure === undefined ? undefined : () => setEditing(true)}
					value={address}
				/>
			</RowList>
			{manage === undefined || forThing === undefined ? null : (
				// 换了地址后重新开始，正在填写的密钥不带到新地址。
				<SignInForm
					flow={FLOW}
					forThing={forThing}
					Icon={KeyIcon}
					key={address}
					label={t("replaceKey")}
					name={PROVIDER_NAME}
					onDone={(attempt) => void action.run((ctx) => manage.signInAgain({ attempt }, ctx))}
					press="row"
				/>
			)}
			<ErrorLine text={action.error} />
			{editing && configure !== undefined ? <AddressSheet configure={configure} onClose={() => setEditing(false)} thing={thing} /> : null}
		</div>
	);
}

/** 更换地址：先填地址，再填这个地址的密钥，两项一起保存。 */
function AddressSheet({ thing, configure, onClose }: { readonly thing: ThingId; readonly configure: Configure; readonly onClose: () => void }) {
	const { t } = useMessages(messages);
	const [typed, setTyped] = useState("");
	const [target, setTarget] = useState<string>();
	const action = useAction(configure);
	const root = parseRoot(typed);
	const forThing = useMemo(
		() =>
			target === undefined
				? undefined
				: { thing, target, start: (_method: string, ctx: Parameters<Configure["startSignIn"]>[1]) => configure.startSignIn({ address: target }, ctx) },
		[configure, thing, target],
	);
	return (
		<RowSheet Icon={LinkIcon} line={null} onClose={onClose} title={t("changeAddress")}>
			{({ close }) => (
				<Stack align="stretch" data-endpoints-address-sheet="" gap="small">
					<RowNote>{t("changeAddressHint")}</RowNote>
					<RowList>
						<InputRow
							autoFocus
							data={{ "data-endpoints-new-address": "" }}
							description={t("addressHint")}
							label={t("address")}
							onChange={(value) => {
								setTyped(value);
								setTarget(undefined);
							}}
							onSubmit={() => setTarget(root)}
							placeholder="https://example.com"
							value={typed}
						/>
					</RowList>
					{typed !== "" && root === undefined ? <RowNote>{t("addressInvalid")}</RowNote> : null}
					{forThing === undefined || target === undefined ? (
						<Stack align="end">
							<Button data-endpoints-next="" disabled={root === undefined} onClick={() => setTarget(root)}>
								{t("next")}
							</Button>
						</Stack>
					) : (
						<SignInForm
							flow={FLOW}
							forThing={forThing}
							key={target}
							name={PROVIDER_NAME}
							onDone={(attempt) =>
								void action.run((ctx) => configure.setAddress({ address: target, attempt }, ctx)).then((result) => {
									if (result.kind === "done") close();
								})
							}
							press="choices"
						/>
					)}
					<ErrorLine text={action.error} />
				</Stack>
			)}
		</RowSheet>
	);
}
