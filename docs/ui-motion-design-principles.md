# UI 动效设计原则（前端改造基准）

> 来源：抖音设计教程《6 个技巧解决 UI 动效问题》（2026-02，通过猫咪日常动作拆解动效细节）。
> 用途：作为 Heimdall `gui/` 前端动效审查与改造的统一基准。后续接手的 Agent 应先读本文档，再动代码。
> 现状基线：Electron + React + Vite + Tailwind CSS v4 + Radix UI + `tw-animate-css`，视觉基调为 WinUI 3 / Fluent 风格（见 `gui/src/components/winui-shell.tsx`、`gui/src/components/ui/switch.tsx` 注释）。

---

## 0. 怎么用这份文档

1. **先读第 1 节**，建立六条原则的判断标准（每条都给了「猫的行为 → 设计语言 → 实现手段 → 反例」）。
2. **再读第 2、3 节**，拿到统一参数和分场景配方，避免各处各调一套数字。
3. **第 4、5 节**是动手时的入口：现状盘点 + 逐文件审查清单。
4. **第 6 节是红线**，任何改造不得违反；**第 7 节是验收标准**，改完必须过。

一句话结论：**动效生硬几乎不是「缓动曲线没调好」，而是漏掉了这六个动作中的一个。** 审查时先找「漏了哪个」，再谈调参。

---

## 1. 六条原则

### 速查表

| # | 原则 | 猫的类比 | 一句话规则 | 主要解决 |
|---|---|---|---|---|
| 1 | 节奏（蓄力） | 起跳前先下蹲 | 交互开始前/开始时要有可见的「准备」信号 | 按钮没有用力感，点了像没点 |
| 2 | 轻重（体量） | 球弹几下，书不动 | 控件越大越重，时长更长、位移更小 | 大面板像纸片一样飘，或小图标拖沓 |
| 3 | 错峰（时序） | 一只鸟飞，旁边才跟上 | 多个元素依次出场，不齐步走 | 整块内容一起淡入，一团糊 |
| 4 | 跟随（尾巴） | 猫停了，尾巴还在动 | 主属性先变，附属属性慢半拍 | 变化太整齐，硬、脆 |
| 5 | 即时（跟手） | 爪子碰到水立刻缩回 | 0 延迟起手，时长花在减速段；中断可改向 | 同样 200ms，就是感觉慢半拍 |
| 6 | 回弹（分寸） | 松手后还在晃 vs 弹一下就停 | 只在有物理落点的地方弹，幅度 ≤4%，只弹一次 | 满屏果冻感，廉价 |

---

### 原则 1｜节奏：起跳前的蓄力

**猫的行为**：起跳前先往下一蹲，把力量压进去，再弹出去。

**设计语言**：任何「有后果」的操作，都要先给一个可见的按压/位移反馈，再释放。反馈是两段：**压进去（快、短）→ 回弹/到位（慢、稍长）**。

**实现要点**

- 按下：`active:scale-[0.97]`（或 `0.985`）+ `transition-transform duration-100 ease-out`，**必须有**，哪怕只有 1px 的位移。
- 释放：回到 1，时长约为按下的 1.6–2 倍，曲线用 `cubic-bezier(0.16, 1, 0.3, 1)`（已在项目中作为标准曲线使用）。
- 滑行类控件（开关、分段控件、Tab 指示器）：先「压扁」再「拉长」最后「轻轻一弹」——即 `scaleX/scaleY` 两段变化，而不是单纯位移动画。
- 拖拽类（滑块、可拖面板）：起手第一帧就要有视觉响应，不能等位移超过 4px 才开始动。

**反例（生硬感来源）**

- 按钮只有 `hover` 变色，没有 `active` 压缩 → 点了没感觉。
- 同一个曲线跑完全程（进去和出来一样）→ 显得机械。

**Heimdall 落点**

- `gui/src/components/ui/button.tsx`：目前只有 `transition-colors duration-120`，**没有任何按压反馈**，属于本原则的 P0 缺口。
- `gui/src/components/ui/switch.tsx`：Thumb 只做 `translate-x` 位移 + hover 尺寸变化，缺「压扁→拉长→到位」三段。
- `gui/src/components/save-split-button.tsx`、`segmented-control.tsx`：同属缺蓄力的高频控件。

---

### 原则 2｜轻重：不同体量的控件，不同的运动节奏

**猫的行为**：小黑碰掉的球会弹好几下，书掉下去纹丝不动。质量越大，动作越「钝」。

**设计语言**：**质量 ≈ 视觉面积。** 控件面积越大，动效时长越长、位移幅度越小、越少回弹；控件越小，越快、越活泼。

**实现要点**

| 体量 | 典型元素 | 时长 | 位移幅度 | 回弹 |
|---|---|---|---|---|
| 极小 | tooltip、badge、状态点、图标 | 90–140ms | 2–4px / scale 0.96 | 轻微或不做 |
| 小 | 下拉项、开关、复选、分段控件 | 120–180ms | 4–8px | 可做 2% |
| 中 | 弹窗、Popover、抽屉、卡片 | 180–260ms | 6–12px / scale 0.96 | 不做 |
| 大 | 整页切换、面板展开、窗口尺寸变化 | 260–420ms | 极小位移或纯淡入 | 不做 |

**反例**

- 大面板用 `scale(0.8)` 弹进来 → 像塑料布。
- 小 tooltip 用 300ms → 鼠标都移走了它还在动。

**Heimdall 落点**

- 已基本符合体量规律：`tooltip 210ms / 130ms`（`index.css:478-481`）、`select 180/120`、`dialog 180`、`upstreams 卡片 320–420ms`。
- 需要复核：`index.css:256` 的 `.popover-panel` 用 `0.14s` + `translateY(3px) scale(0.98)`，属于「中体量」但参数偏轻，且与 `select` 的 180ms 不一致，同类交互应统一。

---

### 原则 3｜错峰：让元素依次出场，引导视线

**猫的行为**：窗外一群鸟，一只先飞，旁边的才跟上。要是一起飞，就是一团糊。

**设计语言**：一组元素的入场要**有先后**，间隔 40–80ms，让眼睛跟着走。方向与阅读方向一致（竖列表从上到下，横向卡片从左到右）。

**实现要点**

- 间隔：`40–60ms`（≤6 个元素时），元素多时用 `60–80ms` 但**只错前 5–6 个**，其余直接跟上，否则总时长失控。
- 总时长上限：**≤ 480ms**（从第一个元素到最后一个元素开始动）。
- 实现方式优先级：CSS 变量 `--i` + `animation-delay: calc(var(--i) * 50ms)`（纯 CSS，可被 `prefers-reduced-motion` 兜底）＞ `tw-animate-css` 的 `delay-*` ＞ WAAPI。**禁止**用 `setTimeout` 逐项挂载（会打断列表虚拟化、卸载不干净）。
- 只对「首次出现」的元素错峰。**状态更新导致的局部变化不要错峰**（那是抖动）。

**反例**

- 列表 20 行同时 `fade-in` → 没有层次，且一次触发大量合成层。
- 每次滚动加载都重播错峰 → 用得越久越烦。

**Heimdall 落点**

- `gui/src/pages/upstreams-page.tsx`（供应商卡片列表）、`logs-page.tsx`（日志行）、`usage-chart.tsx` 图例、`vendor-editor-page.tsx`（表单分块）——目前均无错峰，属 P1 缺口。
- 注意：日志页数据会高频追加，**不应**对新行做错峰入场，只做 1 行 80ms 的插入过渡即可。

---

### 原则 4｜跟随：让局部动作慢半拍，增加柔软感

**猫的行为**：小黑已经停下，尾巴还在动。软的东西不会整块同时静止。

**设计语言**：一次状态变化不是「所有属性同时到齐」，而是**主属性先到位，附属属性滞后 30–80ms**。这制造的是「有质量、有惯性」的错觉，而不是「弹跳」。

**实现要点**

- 分层：
  - 主（必须先变）：位置、尺寸、内容切换、文字。
  - 次（滞后）：背景色、边框色、阴影、描边、相邻元素。
- 滞后用**更长的时长**实现，而不是 `transition-delay`（delay 在交互反馈上会造成「起手迟滞」，见原则 5）。
- 典型配比：主属性 120ms 完成，次属性 200–260ms 完成 → 视觉上「晚半拍跟上」。
- 局部跟随：按钮组、卡片内图标、光晕等，可让 `translate` 与 `scale` 用不同曲线（位移用减速曲线，形变用更陡的曲线），产生「先移动、后变形」的层次。

**反例**

- 主题切换时所有元素同速变色 → 像贴图整体替换，硬。
- 内容已经换了，边框颜色还在原地同时跳 → 没有先后。

**Heimdall 落点**

- 主题切换（`docs/sdlc/theme-switch-option/`、`index.css` 的 `--color-*` 变量体系）：大面积表面（`background`）用 240–260ms，小控件用 120–150ms，天然形成「背景慢半拍」的跟随感。**不要**给 `body` 加全局 `transition: all 200ms`，那会让滚动、缩放、窗口调整都变卡。
- 供应商卡片的 hover：`upstreams-page.tsx:816` 目前 `transition-[background-color,border-color,opacity,box-shadow]` 全部同速 320ms，可改为 `border-color 120ms` + `box-shadow 240ms`。

---

### 原则 5｜即时：同样的动画时长，为什么更跟手

**猫的行为**：爪子一碰到水立刻缩回来——反应发生在 0 时刻，力量发生在之后。

**设计语言**：**「跟手」= 起点响应为 0 延迟，时长花在减速段。** 不是把动画做短，而是把「慢」放在尾部。

**实现要点**

- **入场/反馈一律 `ease-out` 系列**（`cubic-bezier(0.16, 1, 0.3, 1)`、`cubic-bezier(0.22, 1, 0.36, 1)`）。`ease-in` 或 `ease-in-out` 用于入场 = 起手迟滞，是最常见的「说不出哪里怪」的原因。
- **退场一律比入场短**，约 60–70%，可用 `ease-in`（快速离场，不占注意力）：入场 180ms → 退场 120ms。
- **禁止把 `transition-delay` 用在交互反馈上**（按压、hover 变色、开关）。项目里 `index.css:419` 的 `transition-delay: 0.3s` 挂在 `.vllm-thinking-pill:hover::after` 上，是「悬停 300ms 后才出 tooltip」的刻意延迟，属于可接受用法；但同一处的 `transition: ... 0.15s ease`（`index.css:413`）应改为 `--ease-standard`。
- **可中断/可改向**：拖拽、滑块、滚动联动，必须从**当前值**继续，而不是回到起点重播。CSS `transition` 天然支持中断续跑（会从当前计算值插值）；若用 keyframes 动画则会被重置——这类场景优先用 `transition` 或 WAAPI。
- 拖拽过程中禁用过渡（`transition: none` 或用 `data-dragging` 关闭），松手才上曲线。

**反例**

- 拖音量时手指往回拉，滑块还往前飘一段才掉头 → 立刻显得「假的」。
- 所有交互统一 `ease-in-out 300ms` → 拖沓。

**Heimdall 落点**

- `gui/src/pages/application-page.tsx:318`：`transition-[width] duration-300`。两个问题：① 动画 `width` 会触发 layout，应换 `transform: scaleX()`；② 若是进度条类元素反复更新，300ms 会有「追不上」的迟滞，应降到 120–160ms 或改为纯数值更新。
- `index.css:326 / 367`：`transition: ... 0.15s ease` —— `ease` 是 `ease-in-out` 的近亲，用在交互反馈上偏钝，建议改 `ease-out`。
- `winui-shell.tsx`（11 处 motion 相关）：需确认窗口/标题栏相关过渡不使用 `ease-in-out`。

---

### 原则 6｜回弹：掌握分寸，避免满屏果冻

**猫的行为**：弹簧松手后还在晃 —— 晃是「轻」的表现，但用到界面上就过量了；小弹一下刚好。

**设计语言**：回弹是**调味品**，只在「有明确物理落点」的地方使用：拖拽释放、面板吸附、开关到位、卡片滑到位。**不用在淡入、长位移、文字、列表上。**

**实现要点**

- 幅度：overshoot **2–4%**（`scale` 路径如 `0.98 → 1.02 → 1`，或位移超调 4–8px）。超过 6% 就开始「果冻化」。
- 次数：**只弹一次**（一个 overshoot 峰），不要多段震荡。
- 总时长：**≤ 300ms**。
- 实现：优先 CSS `@keyframes` 两段/三段手写（零依赖，和 `popover-in` 一致的做法），不必为此引入 spring 库。若用 spring 参数：`stiffness` 高、`damping` 高（近临界阻尼，`damping ≈ 2 * sqrt(stiffness * mass)` 的 1.0–1.15 倍）。
- 回弹元素不能影响布局（只动 `transform`）。

**反例**

- 每个卡片、每个图标、每次入场都弹一下 → 全屏果冻，廉价。
- 回弹把元素推出容器边界 → 出现滚动条或裁切。

**Heimdall 落点**

- 允许回弹的场景（建议名单）：`save-split-button` 保存成功反馈、开关 Thumb 到位、拖拽释放的卡片归位。
- 当前代码中**基无回弹**，这与 WinUI 的克制基调一致 —— 改造时**不要**为了「灵动」批量加回弹，那是最容易踩的坑。优先用原则 1–5 解决生硬感，原则 6 只做点睛。

---

## 2. 参数体系（建议新增的动效 token）

现状：`gui/src/index.css` 的 `@theme` 里只有一条动效 token（`--animate-status-pulse`，`index.css:175`），其余 117 处动效相关写法散落在 27 个文件里，duration 出现 `120/150/180/200/300/320/420ms` 七个值，easing 混用 `ease`/`ease-out`/`ease-in`/`ease-in-out`/三条 `cubic-bezier`。**第一步改造建议就是收口成一套 token。**

建议加到 `index.css` 的 `@theme`（Tailwind v4）：

```css
@theme {
  /* 时长：按原则 2 的体量分档，不要再写裸数字 */
  --motion-instant: 90ms;   /* 按压、微反馈 */
  --motion-fast: 140ms;     /* 小控件、退场 */
  --motion-base: 180ms;     /* 中小浮层入场 */
  --motion-slow: 260ms;     /* 中体量、卡片 */
  --motion-page: 320ms;     /* 大面板、页面 */

  /* 曲线：入场统一减速，退场统一加速 */
  --ease-standard: cubic-bezier(0.16, 1, 0.3, 1); /* 项目既有标准曲线，沿用 */
  --ease-exit: cubic-bezier(0.4, 0, 1, 1);        /* 约等于 ease-in */
  --ease-emphasis: cubic-bezier(0.22, 1, 0.36, 1);/* 需要更「冲」的入场 */

  /* 错峰 */
  --stagger-step: 50ms;
  --stagger-max: 6; /* 超过就不再加延迟 */
}
```

用法：

- 时长：`duration-[var(--motion-base)]`（Tailwind v4 支持任意数值时长，项目里已在用 `duration-180` 这类写法）。
- 曲线：Tailwind v4 的 `--ease-*` 命名空间会生成 `ease-standard` 这类工具类；若未生效或需显式表达，用 `ease-[var(--ease-standard)]` 兜底。
- 错峰：`style={{ "--i": index }}` + `animate-[fade-in_.18s_var(--ease-standard)_both]` + `[animation-delay:calc(var(--i)*var(--stagger-step))]`，或直接用 `tw-animate-css` 的 `delay-*`。

**迁移策略**：不要一次性全量替换。按第 5 节清单逐文件改，每改一类交互就顺手把该文件的裸数字换成 token，`npm run check` 通过即算完成一个单元。

---

## 3. 分场景配方（Heimdall 高频交互）

| 场景 | 入场 | 退场 | 曲线 | 附加要求 |
|---|---|---|---|---|
| 按钮按压 | 100ms 压至 0.97 | 180ms 回 1 | 入 `ease-out`，出 `--ease-standard` | 必须存在 |
| 开关 / 复选 | 180ms Thumb 位移 + 颜色 120ms | 同左 | `--ease-standard` | 无回弹；颜色可比位移快（违反则是「跟随」的反例） |
| 下拉 / Select | 180ms fade + 6px 微移 + scale .95 | 120ms | 入 `--ease-standard`，出 `--ease-exit` | 已实现，作为基线范本（见 `docs/sdlc/dropdown-animation-enhancements/plan.md`） |
| Popover / Tooltip | 140–180ms | 110–130ms | `--ease-standard` / `--ease-exit` | 位移 3–8px，随 popper 方位 |
| Dialog | 180ms fade + scale .96 | 120ms | 入 `--ease-standard` | 内部内容可再错峰 0/40/80ms |
| 抽屉 / 面板展开 | 260–320ms | 200ms | `--ease-standard` | 内容 opacity 滞后 80ms（跟随）；不动 `width/height`，用 `translate` |
| 列表首屏 | 每行 150ms，错峰 50ms，只错前 6 行 | — | `--ease-standard` | 总时长 ≤ 480ms；新追加行不做错峰 |
| 状态变更（启用/保存/错误） | 颜色 120ms 立即 + 背景/阴影 220ms | — | `--ease-standard` | 保持「主快次慢」；错误态已有 `input-error-flash`，不要叠加振动 |
| 拖拽 / 滑块 | 拖拽中 `transition: none` | 松手 200ms，可 2% 回弹 | `--ease-standard` | 必须可中断改向 |
| 页面 / 路由切换 | 内容 120ms fade-in | 不做退场 | `ease-out` | 桌面应用要「瞬间到位」，禁止整页滑动位移 |
| 主题切换 | 表面 240ms，控件 140ms | — | `--ease-standard` | 不要全局 `transition: all` |

---

## 4. 现有代码盘点（事实，开工前复核）

- 动效相关写法：**27 个文件、117 处**（`transition|animation|keyframes|cubic-bezier|prefers-reduced-motion`）。
- 集中定义处：`gui/src/index.css`（`popover-in`、`status-pulse`、`input-error-flash`、`heimdall-tooltip-in/out`、sonner toast 样式、滚动条）。
- 组件级：`components/ui/*`（button/switch/checkbox/select/dialog/input/badge）、`pages/upstreams-page.tsx`（25 处，最密集）、`vendor-editor-page.tsx`（12 处）、`winui-shell.tsx`（11 处）。
- 无统一 token：仅 `--animate-status-pulse` 一条；duration / easing 全部裸写。
- 无障碍兜底：`index.css:510-516` 已有 `prefers-reduced-motion` 全局降级（`animation-duration: 0.01ms !important` 等）。

复核命令（PowerShell）：

```powershell
# 全量清点
Select-String -Path "gui\src\**\*.tsx","gui\src\*.css" -Pattern "transition|animation|cubic-bezier" | Measure-Object

# 找出裸时长（迁移 token 的目标）
Select-String -Path "gui\src\**\*.tsx","gui\src\*.css" -Pattern "duration-\[?\d+|duration:\s*[\d.]+m?s"

# 找出可能伤性能的属性动画（width/height/top/left/margin）
Select-String -Path "gui\src\**\*.tsx","gui\src\*.css" -Pattern "transition-\[(width|height|top|left|margin)"
```

---

## 5. 审查清单（逐条问自己）

改造时对每个交互问 7 个问题，任一条答「否」就是一个待修点：

1. **有蓄力吗？** 按下/悬停第一帧有没有可见反馈？
2. **体量对得上吗？** 元素大小与时长的档位是否匹配（原则 2 的表）？
3. **该错峰吗？** 一组元素同时出场的地方，是否应该有先后（≤6 项、≤480ms）？
4. **有跟随吗？** 主属性与附属属性是不是同时到齐？能否让次要属性晚 30–80ms？
5. **起手有延迟吗？** 是否用了 `ease-in`/`ease-in-out`/`transition-delay` 做入场或反馈？
6. **退场比入场短吗？** 比例是否在 60–70%？
7. **回弹有分寸吗？** 是否只在有物理落点处、幅度 ≤4%、只弹一次、≤300ms？

**优先级建议**

- **P0（先做，收益最高）**：`button.tsx` 按压反馈缺失；`application-page.tsx:318` 的 width 动画；`index.css:326/367` 的 `ease` 统一为 `--ease-out`；`.popover-panel` 与 `select` 参数对齐。
- **P1（一致性）**：duration/easing 收口到 token；同类交互跨文件统一（弹出类都是 180/120）。
- **P2（层次感）**：列表/卡片/表单分块加错峰；卡片 hover 的次属性滞后。
- **P3（点睛）**：仅在明确落点加 2–4% 回弹。
- **不要做**：整页滑动转场、全局 `transition: all`、批量加弹簧、给日志等高频更新列表加错峰。

---

## 6. 硬约束（不可违反）

这些是项目机制决定的，违反会直接出 bug：

1. **Radix `Presence` 只认 `animation-name` 的变化。** 用 `transition` 实现浮层退场，节点会立即卸载、看不到退场动画；必须让 open/closed 两态的 `animation-name` 不同（`tw-animate-css` 的 `animate-in` / `animate-out` 满足）。详见 `docs/sdlc/dropdown-animation-enhancements/plan.md`。
2. **不要用 `forceMount`。** `SelectContent` 等内部 `DismissableLayer` 带 `disableOutsidePointerEvents: true`，forceMount 会导致 `body { pointer-events: none }` 卡死整个界面。
3. **定位 transform 与动画 transform 分层。** Radix popper 的定位在 `[data-radix-popper-content-wrapper]`，动画 transform 必须加在内层 content 上，否则互相覆盖。
4. **尊重 `prefers-reduced-motion`。** 新增的 JS 驱动动画必须 `matchMedia('(prefers-reduced-motion: reduce)')` 判断；CSS 动画自动享受全局兜底，但仍要保证「关掉动效后功能完整」。
5. **不得阻塞输入。** 动画期间不要禁用 `pointer-events`、不要锁滚动、不要让用户在 300ms 内无法二次点击。
6. **动画期间不做 layout。** 只动 `transform` / `opacity` / `filter`；`width` / `height` / `top` / `left` / `margin` 动画会触发 reflow，逐帧动画时尤其致命（Electron 里直接表现为掉帧）。
7. **窗口失焦/最小化时停循环动画**（如 `status-pulse`），避免后台持续合成。
8. **默认不引入新的动画运行时依赖。** 优先 CSS + `tw-animate-css`，编排复杂时用 WAAPI。若确需 `motion`/`framer-motion` 一类库，必须单独立项说明「现有方案为什么不够」，并按 `AGENTS.md` 的要求给出成熟产品参照。
9. **保持视觉克制。** 本项目基调是 WinUI 3：动效服务信息层级，不服务表演。宁可少一个动效，也不要有「为动而动」的效果。

---

## 7. 验收标准

**可量化**

- 入场 ≤ 260ms（页面级 ≤ 320ms），退场 = 入场 × 0.6–0.7。
- 错峰总时长 ≤ 480ms，参与错峰的元素 ≤ 6–8 个。
- 回弹幅度 ≤ 4%，震荡 ≤ 1 次，总时长 ≤ 300ms。
- 交互反馈的 `transition-delay` = 0。
- 逐帧动画属性只允许 `transform` / `opacity` / `filter`。
- `Duration`、`Easing` 出现处，除有意为之的特例（需注释说明）外，均引用 token。

**流程**

1. `npm run check`
2. `npm test`
3. `npm run gui`（隔离 dev 环境，`.dev-data/`），实际操作验证：按钮按压、开关、下拉、弹窗、抽屉、列表首屏、主题切换、拖拽滑块。
4. DevTools → Animations 面板，把播放速度调到 **0.25x** 逐帧看：检查蓄力是否可见、错峰是否有层次、跟随是否成立、退场是否短于入场。
5. 「关灯测试」：在 DevTools 里把 `animation-duration`/`transition-duration` 归零，确认功能与信息层级依然完整（说明动效只是增强，不是必要信息载体）。
6. 改动涉及 Electron 生命周期/启动性能时，补 `npm run test:electron`。

**评审口径**：不接受「我觉得更好看了」。每条改动要能对应到第 1 节的某一条原则 + 第 3 节的某个配方 + 第 7 节的某个数字。

---

## 8. 附录：视频原始要点（溯源用）

视频 83s，逐句要点（保留原表述，便于对照）：

1. UI 动效设计 6 个细节 —— 「同一组动效，为什么上面生硬，下面却这么顺？」
2. 节奏：猫起跳前先往下一蹲蓄力；开关也一样，按下去先压扁一点，滑过去时拉长，到位再轻轻一弹。
3. 轻重：小黑把球和书都碰掉了，球还能弹几下，书就不动了；同样是弹出来，小提示可以轻快一点，整张面板就得稳一点。
4. 错峰：窗外这群鸟，一只飞，旁边的才跟上；要是把下面三行依次错开，眼睛就能跟着往下看。
5. 跟随：小黑停了，还有哪里在动？尾巴；换首歌时，封面先换，背景的颜色再慢慢跟上。
6. 即时：小黑一碰到水，爪子立刻就缩回来了；拖音量也是，手指突然往回拉，滑块得马上掉头。想要柔软的感觉，让它变形就好，别让它落在手指后面。
7. 即时（对比实验）：一个先冲再收，一个匀速走到底；下面两张卡片，左边看着快，其实它俩同时到 —— 看头 0.1 秒，左边已经走了七成。
8. 回弹：回弹越多就越灵动吗？弹簧手都松了还在晃；换成封面试试，弹成这样像果冻，收一点，轻轻弹一下就够了。
9. 综合案例（车机音乐播放器）：点开音乐，卡片马上响应，快到位的时候再放慢；打开歌单，歌名一行接一行；再换首歌，封面轻轻一弹，背景的颜色慢半拍跟上。
10. 结论：「下次再听到动效有点硬，就拿这张表对照一下，先看看你漏了哪个小动作。」

原始链接：`https://v.douyin.com/Cs6m4KT1u_E/`

**相关文档**

- `docs/sdlc/dropdown-animation-enhancements/plan.md`：本项目已落地的浮层动效基线与 Radix 机制约束，可作为实现范式参考。
- `AGENTS.md`：改造前先看成熟产品（VS Code、WinUI / Fluent Design、Electron 官方文档）如何解决同一问题，再适配 Heimdall。
