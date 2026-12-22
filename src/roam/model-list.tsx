// 设置页的模型列表：搜索、筛选和启用开关，没有启用的模型也列出来。

import { Search, Stack } from "@earendil-works/elanor-react";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import { ErrorLine, type Owned, PickRow, RowHeading, RowList, RowNote, SwitchRow, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useMemo, useState } from "react";
import { byPrefix, newestFirst, OTHER_PREFIX, prefixOf, short } from "../web/app/util.js";
import type { CatalogRow } from "./contract.ts";
import { messages } from "./messages.ts";

type Shown = "all" | "enabled" | "hidden";

/** 能启用模型的人拿到的方法。 */
export type EnableModel = Owned & {
	readonly setEnabled: (args: { readonly model: ModelId; readonly enabled: boolean }, context: Context) => Promise<unknown>;
};

/** 按筛选条件和搜索词选出模型，搜索词的每一段都要出现在 id 或名称里。已启用的隐藏模型始终显示。 */
export function shownRows(rows: readonly CatalogRow[], shown: Shown, query: string): CatalogRow[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	return rows.filter((row) => {
		if (shown === "enabled" && !row.enabled) return false;
		if (shown === "all" && row.hidden && !row.enabled) return false;
		const text = `${row.model} ${row.name}`.toLowerCase();
		return words.every((word) => text.includes(word));
	});
}

/** 按 id 前缀分组，组内新版本在前，顺序和 pi 的管理页相同。 */
export function groupedRows(rows: readonly CatalogRow[]): { readonly prefix: string; readonly rows: CatalogRow[] }[] {
	const groups = new Map<string, CatalogRow[]>();
	for (const row of rows) {
		const prefix = prefixOf(row.model);
		groups.set(prefix, [...(groups.get(prefix) ?? []), row]);
	}
	return [...groups]
		.sort(([a], [b]) => byPrefix(a, b))
		.map(([prefix, members]) => ({ prefix, rows: members.sort((a, b) => newestFirst({ id: a.model }, { id: b.model })) }));
}

export function ModelList({ rows, change }: { readonly rows: readonly CatalogRow[]; readonly change: EnableModel | undefined }) {
	const { t } = useMessages(messages);
	const [query, setQuery] = useState("");
	const [shown, setShown] = useState<Shown>("all");
	const action = useAction(change);
	const groups = useMemo(() => groupedRows(shownRows(rows, shown, query)), [rows, shown, query]);
	if (rows.length === 0) return <RowNote>{t("noCatalog")}</RowNote>;
	return (
		<Stack align="stretch" gap="small">
			<Search aria-label={t("search")} onChange={(event) => setQuery(event.currentTarget.value)} placeholder={t("search")} value={query} />
			<RowList>
				<PickRow<Shown>
					data={{ "data-endpoints-show": shown }}
					label={t("show")}
					onPick={setShown}
					options={[
						{ value: "all", label: t("showAll") },
						{ value: "enabled", label: t("showEnabled") },
						{ value: "hidden", label: t("showHidden") },
					]}
					presentation="dropdown"
					value={shown}
				/>
			</RowList>
			<ErrorLine text={action.error} />
			{groups.length === 0 ? <RowNote>{t("noneFound")}</RowNote> : null}
			{groups.map((group) => (
				<div key={group.prefix}>
					<RowHeading>{group.prefix === OTHER_PREFIX ? t("otherModels") : group.prefix}</RowHeading>
					<RowList>
						{group.rows.map((row) => (
							<ModelRow
								key={row.model}
								onChange={
									// 不能对话的模型只能停用，不能启用。
									change === undefined || (row.notChat !== undefined && !row.enabled)
										? undefined
										: (enabled) => void action.overlap((ctx) => change.setEnabled({ model: row.model, enabled }, ctx))
								}
								row={row}
							/>
						))}
					</RowList>
				</div>
			))}
		</Stack>
	);
}

function ModelRow({ row, onChange }: { readonly row: CatalogRow; readonly onChange: ((enabled: boolean) => void) | undefined }) {
	const { t } = useMessages(messages);
	const facts = [
		...(row.name === row.model ? [] : [row.model]),
		...(row.notChat === undefined ? [] : [t("notChat", row.notChat)]),
		...(row.missing ? [t("missing")] : []),
		row.api,
		t("context", short(row.contextWindow)),
		t("output", short(row.maxTokens)),
		...(row.estimated ? [t("estimated")] : []),
		...(row.images ? [t("images")] : []),
		...(row.levels.length ? [t("thinking", row.levels.join("/"))] : []),
		...(row.cost.input || row.cost.output ? [t("price", String(row.cost.input), String(row.cost.output))] : []),
	];
	return <SwitchRow checked={row.enabled} data={{ "data-endpoints-model": row.model }} description={facts.join(" · ")} label={row.name} onChange={onChange} />;
}
