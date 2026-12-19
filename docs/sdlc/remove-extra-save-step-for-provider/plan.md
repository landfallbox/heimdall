# 去掉 Provider 启用额外保存步骤 — 计划

## 背景与目标

当前供应商编辑区顶部 Switch 与模型 Switch 只修改草稿，点击启用后仍需再点一次 Save 才写入 `config.json`；列表卡片上的 Provider Switch 却已经即时保存，行为不一致。

目标是把**保存详细信息**与**启用/禁用生效**彻底拆成两件事：

- Provider 与模型的详细信息（字段、模型列表、价格、VS Code 元数据等）继续使用草稿 + 手动 Save。
- `enabled` 开关代表已保存、已生效的状态，点击即校验并持久化，不再要求额外点 Save。
- 提供 `Save` / `Save & Enable` 组合按钮，方便用户一键完成“保存当前详细信息并启用”。
- 启用前做必要信息校验（包含 VS Code 自动同步场景），缺项时阻止启用并弹窗说明。

## 交互规则

| 场景 | 行为 |
|---|---|
| 修改 Provider / 模型详细信息 | 只改草稿，显示 Unsaved，必须 Save 才写入 `config.json` |
| 无未保存修改时切换启用/禁用开关 | 立即校验并持久化，失败则回滚开关状态并提示 |
| 有未保存修改时点击启用/禁用开关 | 弹窗提示「有未保存修改」，提供 `Save & Enable`（禁用时为 `Save & Disable`）/ `Cancel`；取消则不改任何状态 |
| 新建 Provider（Draft） | 默认未启用；详细信息的开关禁用并提示先保存；`Save` 创建为禁用，`Save & Enable` 一步创建并启用 |
| 模型详情/列表中的模型 Switch | 与 Provider Switch 同规则；有未保存详情时走弹窗 `Save & Enable`（或 `Save & Disable`） |
| Save 组合按钮 | 主按钮执行当前默认动作，右侧下拉可在 `Save` / `Save & Enable` 间切换；选择后按钮文案立即变化，并持久化到渲染层 `localStorage`（不写入 `config.json`，避免切换偏好触发 Router 重载） |
| Ctrl+S / Cmd+S | 始终执行普通 Save |
| 校验不通过 | 不写入配置，开关保持原状态，弹窗列出缺失项 |

顶层数据流原则：`vendorEditorDraft` 中的 `enabled` 始终与磁盘已保存状态同步，不参与“未保存修改”的业务编辑；`Save & Enable` 在一次 `saveConfig` 调用中同时写入详细改动与 `enabled=true`，只触发一次 Router 重载与 VS Code 同步。

## 校验规则

### Provider 启用 / Save & Enable

复用 `validateVendor` 的全部错误：

- Name 必填
- Base URL 合法（http/https）
- `authentication === "api-key"` 时 API Key 必填
- 启用中的模型 ID 非空且同 Vendor 内唯一
- 自定义价格字段合法
- Request format 合法

### 模型启用 / Save & Enable

- 模型 ID 必填，且不能与同 Vendor 内其他已启用模型重复
- 若 `pricingMode === "custom"`，自定义价格必须合法

### VS Code 自动同步开启时的额外要求

依据 VS Code 官方文档（Model providers / Model configuration reference）与源码 `extensions/copilot/src/extension/byok/vscode-node/customEndpointProvider.ts`：

- Provider：`name`、`vendor: "customendpoint"`、`models`；`apiKey` / `apiType` 按需。
- 模型最低要求：`id`、`name`、`url`；`contextWindow` 设置后 VS Code 推导 `maxInputTokens = contextWindow - maxOutputTokens`；`maxInputTokens + maxOutputTokens` 不得超过上下文窗口。
- `toolCalling` / `vision` 不是所有场景的硬性要求（纯 Chat 模型也可在 Chat 中使用），保持可选、默认 `false`，并由模型信息自动填充。

因此自动同步开启时，模型启用/保存的额外门槛为：

| 字段 | 要求 |
|---|---|
| 模型 ID | 必填、Provider 内唯一 |
| 显示名 `vscode.name` | 可不填，同步时按现有逻辑回退为模型 ID |
| `contextWindow` | 必填、正整数 |
| `maxOutputTokens` | 必填、正整数，且必须小于 `contextWindow`（保证推导出的 `maxInputTokens > 0`） |

联动规则：

1. 自动同步开启时，启用 Provider / Save & Enable Provider 需校验该 Provider 下所有已启用模型的上述元数据；启用模型 / Save & Enable Model 需校验目标模型的元数据。
2. 打开「VS Code auto-sync」开关时，校验当前所有启用中的 Provider/模型，缺项则拒绝打开并弹窗列出清单。
3. 自动同步开启期间保存详细信息时，若 Vendor 已启用且其启用模型缺少上述元数据，阻止保存并弹窗提示。
4. 自动同步关闭时不做 VS Code 元数据门槛，保持原有宽松规则。

## 改动文件

1. `gui/src/app-model.ts`
   - 新增 `getVsCodeModelMetadataIssues(model)`：校验 `contextWindow` / `maxOutputTokens` 及两者大小关系。
   - 新增 `getValidationMessages(validation)`：把 `validateVendor` 的 fields 错误转成去重后的可读列表。
   - 新增 `getVendorEnableIssues(vendor, { syncVsCodeModels })`。
   - 新增 `getModelEnableIssues(vendor, modelIndex, { syncVsCodeModels })`。
   - 新增 `getVendorSaveIssues(vendor, { syncVsCodeModels, enableModelIndex })`。
   - 新增 `getVsCodeSyncIssues(vendors)`：供打开自动同步、保存检查使用。

2. `gui/src/components/save-split-button.tsx`（新增）
   - 导出 `SaveButtonAction = "save" | "saveAndEnable"` 与 `SaveSplitButton` 组件。
   - 主按钮 + 右侧下拉 Popover（使用现有 `Popover`），下拉选择默认动作并回调持久化；支持 busy、dirty/new 高亮、compact 尺寸。

3. `gui/src/App.tsx`
   - 新增 `saveAction` 状态，读写 `localStorage` 键（例如 `heimdall.vendorSaveAction`）。
   - `ModalState` 新增：
     - `validation`：标题、说明、问题列表弹窗。
     - `dirtyToggle`：记录目标（vendor 或 model index）与目标 enabled 值。
   - `updateVendor` 拆分为 `setVendorEnabled(index, enabled)`：
     - 编辑该 Vendor 且有未保存/新建修改 → 打开 `dirtyToggle` 弹窗。
     - 否则基于 `persistedDraft.vendors[index]` 生成候选，校验后乐观更新并写盘；失败回滚 `draft` 与编辑器草稿/基线。
   - 新增 `setVendorModelEnabled(modelIndex, enabled)`：
     - 新建 Draft / 有未保存修改的处理同上；否则基于持久化 Vendor 校验并即时写盘，失败回滚。
   - `saveVendorEditor(target?)`：
     - 目标可为 `{ kind: "vendor", enabled }` 或 `{ kind: "model", modelIndex, enabled }`；无目标即普通 Save。
     - 校验 `validateVendor` 与自动同步元数据要求，失败弹出 `validation` 弹窗。
     - 一次 `writeConfig` 写入 `enabled` 变更 + 当前草稿详细信息；成功后同步编辑器草稿、基线、persistedDraft。
   - `confirmDirtyToggle`：从弹窗调用 `saveVendorEditor(target)`。
   - `setAppSetting("syncVsCodeModels", true)`：打开前调用 `getVsCodeSyncIssues(persistedDraft.vendors)`，有问题则弹 `validation` 弹窗并中止。
   - 向 `UpstreamsPage` 透传 `saveAction`、`onSaveActionChange`、`onSaveVendorAndEnable`、`onSetModelEnabled`。

4. `gui/src/pages/upstreams-page.tsx`
   - 扩展 Props：`saveAction`、`onSaveActionChange`、`onSaveVendorAndEnable`、`onSetModelEnabled`。
   - Provider 编辑器顶栏与列表 Switch 共用 `onEnableVendorChange`。
   - 向 `VendorEditorPage` / `SelectedModelDetailPane` 传递开关回调与保存动作。

5. `gui/src/pages/vendor-editor-page.tsx`
   - Provider 顶栏 Switch 改调 `onSetVendorEnabled`；新建 Draft 时禁用并提示“Save this provider first”。
   - `ModelListRow` 与 `SelectedModelDetailPane` 的模型 Switch 改调 `onSetModelEnabled`；新建 Draft / busy 时禁用。
   - 顶栏 Save 按钮替换为 `SaveSplitButton`，绑定 `saveAction`、`onSaveVendor`、`onSaveVendorAndEnable`；Ctrl+S 仍调用 `onSaveVendor`。
   - 移除 Switch 经由 `onUpdateVendor` / `onUpdateVendorModel("enabled")` 修改草稿的旧路径。

6. `App.tsx` 弹窗渲染
   - 新增 `validation` 弹窗：列出问题项，OK 关闭。
   - 新增 `dirtyToggle` 弹窗：描述当前有未保存修改及目标对象，按钮 `Cancel` / `Save & Enable`（或 `Save & Disable`）。

7. 文档
   - `README.md` 的 VS Code 同步说明补充：自动同步开启时，启用/保存模型需填写 context window 与 max output tokens（显示名可回退为模型 ID）。

## 影响面

- 仅 GUI 层与校验 helper；不修改 `config.json` 结构、后端 Router 逻辑、IPC 契约与 `vscode-sync.ts` 写盘逻辑。
- 即时开关写入仍走现有 `saveConfig`：触发 Router 热重载、熔断器重建与（若开启）VS Code 同步；每次切换会有一次写盘，busy 状态防重。
- 写盘失败（如 revision 过期）时回滚界面与编辑器草稿/基线并弹出错误 toast。

## 验证

1. `npm run check`（TypeScript 检查）
2. `npm test`（含新增 app-model 校验用例）
3. `npm run gui:build`（GUI 构建）
4. 手动验证要点：
   - 修改详细信息后点启用 → 弹窗 `Save & Enable` / `Cancel`；取消不变，确认后一次写盘并生效。
   - 无草稿修改时切换 Provider/模型开关 → 立即生效，无需再点 Save。
   - 新建 Provider：Draft 状态开关禁用；`Save` 创建为禁用；`Save & Enable` 一步创建并启用；保存后再点开关直接生效。
   - Save 下拉切换默认动作，重启后保持选择。
   - 开启 VS Code 自动同步：缺少 `contextWindow` / `maxOutputTokens` 或 `contextWindow <= maxOutputTokens` 的启用模型被拦截并弹窗列出；补齐保存后可开启；开启同步后保存/启用缺项同样被拦截。
   - 关闭自动同步后不再卡 VS Code 元数据。
