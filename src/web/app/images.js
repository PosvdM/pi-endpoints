// @ts-check
// “图像模型”页：列出服务已添加的图像模型 ID，可以添加和删除。服务的模型目录不列出图像模型，只能手动填写。
import { useState } from "preact/hooks";
import { draftKey } from "./settings.js";
import { html } from "./ui.js";

/** @typedef {import("./util.js").Service} Service */
/** @typedef {import("./store.js").Store} Store */
/** @typedef {import("./settings.js").Drafts} Drafts */

/**
 * 输入框里没添加的内容存在 drafts 里，同一服务切换标签页时保留，切到别的服务时丢掉。
 * @param {{ store: Store; service: Service; drafts: Drafts }} props
 */
export function ImageModels({ store, service, drafts }) {
	const draft = draftKey.image(service.name);
	const [value, setValueState] = useState(() => /** @type {string} */ (drafts.get(draft) ?? ""));
	/** @param {string} next */
	const setValue = (next) => {
		if (next) drafts.set(draft, next);
		else drafts.delete(draft);
		setValueState(next);
	};
	const images = service.images ?? [];
	/** @param {Event} event */
	const add = async (event) => {
		event.preventDefault();
		const id = value.trim();
		if (!id) return;
		// 请求排队期间输入框可能已经换成下一个 ID，这时不清空。按 drafts 判断，请求期间切走了标签页也对。
		if (await store.act("setImageModel", { name: service.name, id, enabled: true }, { okText: "已添加图像模型" })) {
			if (/** @type {string} */ (drafts.get(draft) ?? "").trim() === id) setValue("");
		}
	};
	/** @param {string} id */
	const remove = (id) => store.act("setImageModel", { name: service.name, id, enabled: false }, { okText: "已删除图像模型" });
	return html`<div class="card image-models">
		<div class="hint image-hint">供 codemode 的 <span class="mono">models.generateImages()</span> 出图，在 pi 里写成 <span class="mono">${service.name}/模型 ID</span>。服务的模型目录不列出图像模型，请按服务的设置填写 ID。</div>
		${images.length
			? html`<ul class="image-list">${images.map((id) => html`<li key=${id}><span class="mono">${id}</span><button class="btn small danger" onClick=${() => remove(id)}>删除</button></li>`)}</ul>`
			: html`<div class="hint">还没有添加图像模型</div>`}
		<form class="key-row image-add" onSubmit=${add}>
			<input class="input" placeholder="模型 ID，如 codex/gpt-image-2" value=${value} onInput=${(/** @type {Event} */ event) => setValue(/** @type {HTMLInputElement} */ (event.currentTarget).value)} />
			<button class="btn" type="submit" disabled=${!value.trim()}>添加</button>
		</form>
	</div>`;
}
