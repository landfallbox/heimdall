# 新建模型默认使用下拉选 Model ID — 计划

> 轻量改动：聚焦 `gui/src/pages/vendor-editor-page.tsx` 内 `SelectedModelDetailPane` 的模型 ID 输入方式与状态控制，不改后端、IPC 与配置结构。按本项目 `docs/sdlc/` 对小改动的既有约定，合并生成单一 `plan.md`（跳过独立 `intent.md` / `spec.md`）。

## 需求背景与已确认意图

### 当前问题

在 Providers 页面的右侧模型详情面板 `SelectedModelDetailPane`（`gui/src/pages/vendor-editor-page.tsx`）中：

1. **新建模型默认进入手动输入框**：
   - 第 796 行：`const [manualInputMode, setManualInputMode] = React.useState(() => modelOptions.length === 0 || !model.id);`
   - 第 801–803 行：`useEffect` 以 `[index, modelOptions.length, model.id]` 为依赖，再次执行 `setManualInputMode(modelOptions.length === 0 || !model.id)`。
   - 当点击 `+ Add model` 新增模型（`gui/src/App.tsx` 第 796–803 行 `addVendorEditorModel` 写入 `{ id: "", enabled: true }`）时，`!model.id` 恒为 `true`，导致即便该 Provider 已有可用候选列表（`modelOptions.length > 0`），新建模型依然默认显示手动 `<Input>`（占位 `Enter model id (e.g. gpt-5-mini)`）。
2. **候选为空时无法切到下拉框触发拉取**：
   - 第 1000 行：`{manualInputMode || modelOptions.length === 0 ? <Input ... /> : <Select ... />}`
   - 第 1037 行：`{modelOptions.length > 0 && <Button ... />}`
   - 当某个 Provider 尚未配置任何模型且未点过 `Fetch`（`modelOptions.length === 0`）时，界面不仅强制回退到 `<Input>`，还会隐藏切换按钮，用户无法通过点击下拉框触发 `onLoadVendorModelsOnSelect` 静默拉取。
3. **手动输入打字会被中途打断（附带隐患）**：
   - 第 801–803 行的 `useEffect` 监听了 `model.id` 与 `modelOptions.length`。用户在手动 `<Input>` 中打字时，`onChange`（第 1006 行）会实时更新 `model.id`，进而使 `modelOptions` 收录该 `id`（`getVendorModelOptions` 会合并当前 Provider 已配模型 ID）。只要 `model.id` 变为非空且 `modelOptions.length > 0`，`useEffect` 就会立刻把 `manualInputMode` 重置为 `false`，打字刚输入第一个字符就被强制切回 `<Select>`。

### 期望结果（已与用户确认）

- **默认展示下拉选（含候选为空场景）**：无论当前 `modelOptions` 是否有值、也无论 `model.id` 是否为空，新建或选中模型时默认展示 `<Select>` 下拉框，并始终保留右侧切换按钮（`<PencilLine />` / `<ListFilter />`）。
- **保持既有拉取时机**：仅在用户点开 `<Select>` 时通过 `onOpenChange` 触发 `onLoadVendorModelsOnSelect()` 静默拉取 `/models`（`gui/src/App.tsx` 第 918–920 行），不在点击 `+ Add model` 时预拉取。
- **输入模式重置粒度**：仅在切换选中的模型（`index` 变化）时恢复默认下拉模式；停留在当前模型手动输入期间，不因 `model.id` 或 `modelOptions.length` 变化重置 `manualInputMode`。

### 明确不做的事（Out of Scope）

- 不修改 `addVendorEditorModel`（新增模型时不主动发请求）。
- 不修改 `commitModelIdChange` 与 `<Input>` 既有的 `onChange` / `onBlur` / `Enter` 处理逻辑。
- 不修改左侧 `ModelListRow` 的空占位文案（`Select model ID...`）、详情顶栏标题（`New model`）、批量 `Import` 弹窗（`AddVendorModelsDialog`）或其它页面的 `<Select>`。
- 不修改公共组件 `gui/src/components/ui/select.tsx`。

---

## 技术约束与易错点分析

### 1. 最容易出问题的一步：`<Select>` 从有值模型切到空 `id` 模型时的受控状态与展示

- **隐患**：`upstreams-page.tsx` 第 712 行渲染 `<SelectedModelDetailPane>` 时未传 `key`。以前当 `model.id === ""` 时总会切到 `<Input>` 从而卸载 `<Select>`；改为默认始终渲染 `<Select>` 后，如果用户先选中一个已有模型（如 `model.id = "deepseek-v4-1-flash"`），再点击 `+ Add model` 或切换到空白模型（`model.id = ""`），`<Select>` 会保持挂载。
- 原第 1016 行写法为 `value={model.id || undefined}`：`value` 从字符串变为 `undefined` 会导致 Radix `Select`（`useControllableState`）从受控模式退回非受控模式，可能引发控制台警告或界面继续残留上一个模型的显示文本。
- **应对**：
  1. 将 `value={model.id || undefined}` 改为 `value={model.id || ""}`（始终为受控 `string`；`""` 不匹配任何 `SelectItem` 时，`<SelectValue placeholder="Select model" />` 会正常显示占位提示）。
  2. 为 `<Select>` 增加 `key={index}`，确保切换不同模型索引时彻底重置下拉控件内部状态。

### 2. `modelOptions.length === 0` 时展开下拉框的空状态呈现

- **隐患**：当 Provider 没有已配置模型且尚未拉取过（或 Base URL 未填、上游 `/models` 返回空 / 静默失败）时，点开 `<Select>` 会因为 `<SelectContent>` 内没有任何子元素而缩成一条窄空白框。
- **应对**：在 `<SelectContent>` 内补充 `modelOptions.length === 0` 分支，渲染单行非可选英文提示（与整页英文 UI 规范一致）：
  - 例如：`<div className="px-2.5 py-1.5 text-center text-xs text-muted-foreground">No models available</div>`
  - 注意：`gui/src/components/ui/select.tsx` 第 81 行的 `SelectPrimitive.Viewport` 带有一条 `h-[var(--radix-select-trigger-height)]`（约 `32px`）样式约束，因此空状态提示应保持简短单行（`text-xs` + `py-1.5` 约 `28px`），避免换行撑高被裁切；同时不采用 `SelectItem value="__empty"` 之类魔法值，杜绝与真实模型 ID 冲突。
  - 当点开触发 `onLoadVendorModelsOnSelect()` 成功拉取到模型后，`modelOptions` 更新会在原地把提示替换为 `<SelectItem>` 列表。

### 3. 备选方案对比

- **方案 A（推荐，采用）**：在 `gui/src/pages/vendor-editor-page.tsx` 内调整 `SelectedModelDetailPane` 的 `manualInputMode` 状态、`useEffect([index])`、`<Select key={index} value={model.id || ""}>`、空状态提示以及常驻切换按钮。
  - 优点：仅修改 1 个文件，不干扰 `SelectedModelDetailPane` 面板内 `copied` / `specialTier` 等其它局部状态，同时彻底解决受控 `value` 与打字切回问题。
- **方案 B（备选）**：在 `gui/src/pages/upstreams-page.tsx` 第 712 行为 `<SelectedModelDetailPane>` 加上 `key={activeModelIndex}` 来代替内部 `useEffect([index])` 重置状态。
  - 缺点：切换模型会整棵销毁重建详情面板，且同一 `index` 下切到手动清空再切回下拉时仍需把 `Select` 的 `value` 改为 `model.id || ""`；改动波及两个文件，不如方案 A 内聚。

---

## 改动清单（按实现顺序）

仅修改 1 个文件：`gui/src/pages/vendor-editor-page.tsx`（`SelectedModelDetailPane` 内）：

1. **调整 `manualInputMode` 初始化与重置逻辑**（第 796、801–803 行）：
   - 初始值改为 `React.useState(false)`。
   - `useEffect` 改为仅监听 `[index]` 并调用 `setManualInputMode(false)`，不再依赖 `modelOptions.length` 与 `model.id`。
2. **移除渲染分支中对 `modelOptions.length === 0` 的强制回退**（第 1000 行）：
   - 由 `{manualInputMode || modelOptions.length === 0 ? ... : ...}` 改为 `{manualInputMode ? ... : ...}`。
3. **加固 `<Select>` 受控值与空列表兜底**（第 1015–1034 行）：
   - 为 `<Select>` 增加 `key={index}`，并将 `value={model.id || undefined}` 改为 `value={model.id || ""}`。
   - 在 `<SelectContent>` 内，当 `modelOptions.length === 0` 时展示单行英文空状态提示 `No models available`，否则正常渲染 `modelOptions.map(...)`。
4. **始终显示右侧切换按钮**（第 1037–1048 行）：
   - 移除外层 `{modelOptions.length > 0 && (...)}` 限制，使列表为空时用户依然可通过点击 `<PencilLine />` 切换到手动输入，点击 `<ListFilter />` 切回下拉选。

---

## 影响面

- 仅影响桌面端 `Providers` 页第 3 栏 `SelectedModelDetailPane` 的 `Model ID` 交互 UI。
- 不影响代理转发逻辑（`src/`）、IPC 协议（`gui/electron/`）、`config.json` 读写与 `getVendorModelOptions` 计算。

---

## 验证计划

1. **静态检查与打包**：
   - `npm run check`（`tsc --noEmit` 与相关脚本检查）
   - `npm run gui:build`（Vite 前端构建验证）
2. **自动化回归**：
   - `npm test`（全量节点测试套件，预期全部通过）
3. **手动 GUI 验证**（`npm run gui`，覆盖核心与边界场景）：
   - **已有模型 / 已拉取列表的 Provider**：点击 `+ Add model`，右侧 `Model ID` 默认展示下拉框（占位 `Select model`）及右侧铅笔切换按钮。
   - **完全空模型列表的新建 Provider**：点击 `+ Add model`，右侧 `Model ID` 仍默认展示下拉框及铅笔切换按钮；展开下拉框可触发 `listVendorModels`（有有效 Base URL / Key 时动态加载出列表；无候选时显示 `No models available`，不出现空白窄条）。
   - **手动输入稳定性**：点击铅笔切到 `<Input>` 后连续输入自定义 ID（如 `custom-model-1`），输入过程不会被弹回下拉框；点击列表图标可切回下拉框。
   - **模型切换一致性**：在已有模型（非空 `id`）与新建模型（空 `id`）间切换时，下拉框正确显示对应模型的 ID 或 `Select model` 占位符，不残留上一个模型的值，且切换后恢复默认下拉模式。
