# 交接：图像模型（2026-11-30）

## 状态

- 用户已同意方案，可以直接开工，做完后按下文交付并发版，中间不用再问用户。
- 还没改任何代码。分支 `feat/image-models` 上只有这份文档，分支基于 main 的 `f6d9e29`（版本号 0.5.0）。
- 交接原因：模型额度用完。

## 目标

让每个服务可以额外启用图像模型，和对话模型注册在同一个服务名下，例如 `magpie/codex/gpt-image-2`。注册后，pi codemode 里的 `models.generateImages()` 可以用它出图，也可以传参考图。

用户定的三点：

1. 图像模型由用户在管理页手动添加模型 ID，不做自动获取。原因：Magpie 的 `/v1/models` 不列图像模型；Magpie 只在出图 MCP 的工具说明里列出图像模型，而且要先在 Magpie 设置里选好默认图像模型才有这个列表。
2. 合并后发 0.6.0。
3. 不接 Magpie 的出图 MCP。

## 做法

1. **配置**：`ServiceConfig`（`src/config.ts`）加 `images?: string[]`，存已添加的图像模型 ID，和 `enabled` 分开。`serviceProblem()` 校验：字符串、非空、不重复。改名时随服务配置一起保留。
2. **请求实现**：新建 `src/images.ts`，导出 `generateImages(model, context, options)`。参照 Magpie 自带 pi 扩展的出图函数（yetone/magpie 的 `internal/agent/pi_extension.ts` 里的 `draw()`）：
   - 请求 `POST {root}/v1/images/generations`，请求头带 `content-type`、`authorization: Bearer <options.apiKey>`，再合并 `options.headers`。pi 组装模型时把图像模型的 `headers` 设为 `undefined`，密钥和请求头在请求时由 `Models.generateImages()` 的 `applyAuth()` 放进 `options`。
   - 请求体：`model`、`prompt`（`context.input` 里所有文字块用换行连起来）、`response_format: "b64_json"`；有图片块时加 `images`，每项是 `data:<mimeType>;base64,<data>`。`images` 是 Magpie 的扩展字段，OpenAI 标准用的是 `/v1/images/edits`。
   - 尺寸：`options.size` 是 `宽x高` 时放进 `size`，是 `1K`、`2K` 这类时放进 `resolution`（Magpie 的请求体有这个字段）；`options.aspectRatio` 换算成最接近的 `1024x1024`、`1024x1536` 或 `1536x1024`，只在 `size` 没有给出宽×高时使用。
   - 返回：`data[].b64_json` 转成 `{ type: "image", data, mimeType }`，类型取 `mime_type`，没有时用 `image/png`；`data[].url` 转成文字块；有 `text` 时加文字块；有 `usage` 时转成 pi 的 `usage`。出错时不抛出，返回 `stopReason: "error"`（signal 已中止时为 `"aborted"`）和 `errorMessage`，HTTP 错误带上服务端的 `error.message`。
   - 返回对象的形状见 pi-ai 的 `AssistantImages`（`types.d.ts`）。
3. **注册**（`src/endpoints.ts` 的 `register()` 和 `refreshModels`）：
   - `models` 里在对话模型后面加图像模型：`{ type: "image", id, name: id, api: "pi-endpoints-images", baseUrl: <root>/v1, input: ["text", "image"], output: ["image"], cost: 全 0 }`；`ProviderConfig` 加 `images: { "pi-endpoints-images": { generateImages } }`。
   - 现在服务没有已启用的对话模型时就注销。改为对话模型和图像模型都没有时才注销。
   - `refreshModels` 返回的列表也要带上图像模型（旧式 `ProviderConfig.refreshModels` 返回的是各类模型混在一起的列表，pi 用它整个替换）。
   - 请求头：服务的 `headers` 要像对话模型一样经过 `escapeConfigValue()` 转义再交给 pi。
4. **兼容旧版 pi**：README 写的是需要 pi 1.3.0 或更高版本。已核实：pi 1.5.0、1.6.1、1.7.0 的 `dist/core/provider-composer.js`（`extensionModelFromDefinition()`）支持扩展注册 `type: "image"` 的模型；1.3.0 和 1.4.0 不支持，图像模型会被当成对话模型。需要识别不支持的 pi，在旧版上不注册图像模型，只注册对话模型。识别方法还没定，可以考虑检查 pi-ai 是否导出 1.5 才有的图像相关接口，或者比较 pi 的版本号；用 1.3.0 和 1.5.0 实际验证。本机测试用的 pi 包副本见用户的机器记录。
5. **管理页**：
   - 接口：加 `setImageModel`，请求体 `{ name, id, enabled }`，添加或删除一个图像模型，经过 `beginChange()`、保存、`registerAll()`，和其他修改操作一样。状态里每个服务带上 `images`。在技术文档「管理页」的接口列表里写明。
   - 前端：在“模型”页加“图像模型”一节，列出已添加的 ID，每个带删除按钮，下面是输入框加“添加”按钮。只做添加和删除，不做测试按钮，也不能设为默认模型。改完按 `test/web-ui-checklist.md` 核对。
   - 目录里名字带 `image` 的模型仍按现有规则隐藏、不能作为对话模型启用（`resolveModel()`、`setEnabled()`），不受影响。
6. **测试**：
   - `test/images.test.ts`：请求体（文字拼接、参考图、尺寸换算）、请求头、返回转换（b64、url、text、usage）、HTTP 错误和中止。
   - `test/endpoints.test.ts`：只有图像模型的服务也注册；`refreshModels` 返回图像模型；`images` 的校验；旧版 pi 上不注册图像模型。
   - `test/web.test.ts` 和 `test/web-ui.test.ts`：`setImageModel` 接口和“图像模型”一节。
   - 真实验证：在 pi 1.7 里用 codemode 调 `models.generateImages()`，`codex/gpt-image-2` 和 `agy-cli/gemini-3.1-flash-image` 各出一张图（后者会消耗 Antigravity 额度，一次约 2.8 万 token）。
7. **文档**：README 写使用方法和限制（模型 ID 要手动添加；参考图用的是 Magpie 的扩展字段，别的中转站可能不认；GPT Image 的尺寸后端不一定照做；需要 pi 1.5 或更高版本）。`docs/architecture.md` 补模块表、注册方式、文件格式、管理页接口和测试列表；删掉「models.dev」一节里“插件不把它们注册成 pi 的分类模型或图片模型”这句里关于图片模型的说法。

## 交付和发版

1. 在 `feat/image-models` 上提交（中文提交信息），删除这份交接文档，开 PR。
2. 派一个 GPT 子代理审查，只报问题和严重程度，不提修改建议；有问题修好再合并。
3. 用 merge commit 合并，删掉远端分支。
4. 按 `docs/architecture.md`「发布流程」发 0.6.0：`npm version 0.6.0 --no-git-tag-version`，单独一个提交，提交信息写“版本号改为 0.6.0”，推送到 main，再创建 GitHub Release `v0.6.0`，由工作流发布到 npm。
5. 发版后把本机的 pi-endpoints 更新到 0.6.0（`pi update --extensions`），在管理页添加两个图像模型试用。

## 注意事项

- 公开仓库：文档和提交信息里不写服务器地址和用户的服务名，用“Magpie 服务”之类的泛称。
- 用户对 GPT Image 想用 2.6 的需求无法满足：Magpie 走 ChatGPT 账号出图时由后端决定用哪个模型，传什么名字结果都一样。这一点在 README 的限制里写清，但不要写成插件的问题。
