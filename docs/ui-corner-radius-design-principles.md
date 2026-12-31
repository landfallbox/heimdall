# UI 圆角设计原则（前端改造基准）

> 来源：抖音《999 个小技巧，让你 Vibe 的产品更有质感》第 004 期「让圆角变得规整与连续的焚决」（`https://v.douyin.com/hAe-3UJbpg8/`）。本期只讲一件事的两个面：**递进式圆角（等距内缩）** 与 **连续曲率圆角（超椭圆 / squircle）**。
> 说明：视频本体受平台限制未能取流，本文的第 13 节按作者文案逐条还原要点，其余推论、参数与项目落点由本文档补全，技术细节以 MDN / CSS Borders Level 4 为准（见第 6 节参考链接）。
> 用途：作为 Heimdall 前端圆角审查与改造的统一基准。接手改造的 Agent 先读完本文，再动代码。
> 现状基线：Electron 42 + React 18 + Vite + Tailwind CSS v4 + Radix UI，视觉基调 WinUI 3 / Fluent 2（见 `gui/src/index.css` 顶部注释、`gui/src/components/winui-shell.tsx`）。除主界面外还有一套 Rust WebView 渲染的安装器向导（`crates/heimdall-installer/src/ui/wizard.html`，Windows 走 WebView2、macOS 走 WKWebView），圆角规则同样适用，但**技术上限不同**（见第 6 节）。

---

## 0. 怎么用这份文档

1. **读第 1 节**：认清圆角别扭的两个病根，避免「哪里不好看就调那个数字」。
2. **读第 2、3 节**：掌握两条硬规则——等距内缩（可精确计算）与连续曲率（可量化调参）。
3. **读第 4、5 节**：拿到配套的标尺、光学修正，以及**本项目该不该全站上超椭圆**的判断（重要，别盲从视频）。
4. **第 6–8 节**是动手入口：兼容性红线、Tailwind v4 落地代码、现状盘点。
5. **第 9–12 节**是执行顺序、审查清单、验收标准与红线。

一句话结论：**嵌套圆角的别扭，10 次里有 9 次不是「圆角不好看」，而是「内外两个圆角不同心」；剩下 1 次是「圆弧与直边在切点处曲率突变」。** 先修同心，再谈连续曲率。

---

## 1. 问题是什么：两个病根

### 病根 A：内外圆角各自设置，圆心不一致

外层 `14px`、里层 `10px`、间距却是 `20px` —— 两个弧的圆心不在一起。后果有三：

- 拐角处留白一会儿宽一会儿窄，沿 45° 方向明显「挤」或「松」；
- 内层看起来比外层「更方」或「更圆」，层级关系读不出来；
- 嵌套三层以上，每层都靠手调，改一次外层就要改一串里层。

### 病根 B：椭圆弧与直边在切点处曲率突变

`border-radius` 画的是四分之一**椭圆**（正圆角时是圆弧）。圆弧的曲率恒为 `1/r`，直边曲率为 `0` —— 两者相切处曲率从 `1/r` 突跳到 `0`，人眼把它读成一道**折痕**，圆角看起来「贴上去的」「有点钝」。这就是 iOS 用连续曲率（squircle）的原因。

> 两条病根的修法互不干扰：A 只跟**尺寸**有关，B 只跟**曲线形状**有关。可以只修 A，也可以两个都修。

---

## 2. 原则一：等距内缩（同心圆角）

### 规则

设外层圆角半径 `r_outer`，内外两层边缘之间的距离为 `d`（就是内边距 / 间距），则内层半径：

```
r_inner = max(0, r_outer - d)
```

多层嵌套递推：

```
r_n = max(0, r_0 - Σ d_i)      // d_i 为第 i 层到第 i-1 层的边缘间距
```

### 为什么是「减」

两个共享同一圆心的圆弧，半径分别为 `r` 与 `r − d` 时，沿**任意方向**（水平、垂直、45° 对角线）的间距都恰好等于 `d`——拐角留白才是均匀的。若里层半径取 `r`（不减），45° 方向的间距约等于 `0.29r`，而水平方向是 `d`，肉眼立刻看出「角上顶住了」；若里层半径取更小值，里层就更方，形成「外圈圆、内圈方」的偏心感。

### 边界情况

| 情况 | 处理 |
|---|---|
| `r_outer − d < 0`（间距大于半径） | 内层取 `0`；若不想出现硬直角，把内层设为 `2–4px`（视觉上仍有「柔边」），或**加大外层半径**而不是硬撑 |
| 内层是 `rounded-full`（药丸 / 圆形） | 不参与本规则。半径已由高度决定，等价于 `r = h/2` |
| 内层被外层 `overflow: hidden` 裁掉 | 内层**不必**再设圆角，交给外层裁剪（避免「回」字双描边） |
| 内层需要独立背景 / 描边 / 可交互 | 才需要自己的圆角，且必须按公式算 |
| 内外边缘不平行（内层有负 margin 或贴边） | 先对齐边缘，再套公式；不同心的场景不要强行套 |

### 配套：内容不能顶到弧线上

内容框是矩形的，弧线是弯的。内边距太小时，文字/图标会「咬」到圆角。经验阈值：

- 安全：`padding ≥ r`；
- 可接受下限：`padding ≥ 0.3r`（此时内容角点仍在外弧内侧）；
- 低于下限：要么加 padding，要么降半径。

---

## 3. 原则二：连续曲率（超椭圆 / squircle）

### 规则

```css
.card {
  border-radius: 14px;                    /* 决定「角有多大」 */
  corner-shape: superellipse(1.25);       /* 决定「角是什么形状」 */
}
```

`corner-shape` 不替代 `border-radius`，是**在其之上改曲线形状**；`border-radius: 0` 时它不生效。

### 参数含义

规范把 `superellipse(K)` 定义为指数 `n = 2^K` 的超椭圆 `|x|^n + |y|^n = 1` 的四分之一。`K` 就是那个可调的「连续度」：

| K | n | 形状 | 观感 | 建议用途 |
|---|---|---|---|---|
| `0` | 1 | 直线斜切（`bevel`） | 菱形感 | 标签、票据切口 |
| `1` | 2 | 正圆（`round`，默认） | 标准圆角，切点有折痕 | 现状 |
| `1.15–1.35` | ≈2.2–2.5 | 轻微连续 | 顺、但说不出哪里变了 | **本项目推荐区间** |
| `2` | 4 | `squircle` | 明显「图标感」，偏方 | App 图标、大尺寸品牌卡 |
| `∞` | ∞ | 直角（`square`） | 方块 | 不用 |

关键词与 `superellipse()` 的等价关系：`round`=1、`squircle`=2、`bevel`=0、`scoop`=−1、`notch`=−∞、`square`=∞。负值生成**内凹**曲线（少数场景：票券、科幻边框），本项目不需要。

### 指数大于 2 为什么就没折痕了

超椭圆在坐标轴交点处的**曲率随 n 增大趋近于 0**。`n = 2` 时交点曲率是 `1/r`，与直边的 `0` 相撞，产生曲率突变；`n > 2` 时曲线在接近直边时已经「放平」，曲率连续地降到 0，切点处不再有折痕。`K = 1.25`（n≈2.38）已经足够消掉大部分生硬感，又不会明显变形。

### 调参注意

- **同半径下超椭圆看起来更「方」、更贴合边框**。切换形状后通常需要把半径 `+1–2px`（或把 `K` 压在 1.2–1.3）才能保持原有的圆润观感。
- 小半径（≤ 6px）无意义：曲线差异被像素吃掉，只增加渲染开销。**只在 ≥ 10px 的面（容器、浮层）上用。**
- `border-radius: 50%` 的圆形按钮上**不要**加 `corner-shape`，否则圆会变成方圆角。
- 边框、`outline`、`box-shadow`、`backdrop-filter` 都会跟随新曲线（这是它优于 `clip-path` 的关键）；但**内容仍按矩形排布**，凹陷类形状必须留 padding。
- 不做 `transition: corner-shape`（形态 morph 只在特意设计的交互里用），静态表面应用即可，避免高频重绘。

---

## 4. 配套规则（尺寸标尺 + 光学修正）

### 4.1 先把标尺收成 6 档

圆角值必须从有限档位里取，禁止随手 `2/3/5/7/11/13px`。建议（对齐现有 `@theme`，只做微调）：

| 令牌 | 值 | 语义 | 典型元素 |
|---|---|---|---|
| `--radius-xs` | 4px | 微元素 | 复选框、图中图小块、图例色块 |
| `--radius-sm` | 6px | 内嵌小块 | 代码块、行内 chip、迷你按钮 |
| `--radius-md` | 8px | 小控件 | `xs` 按钮、tag、内嵌小卡 |
| `--radius-lg` | 10px | 标准控件 | button / input / select / 列表行 |
| `--radius-xl` | 14px | 容器 | card / section / panel / 页面区块 |
| `--radius-2xl` | 16px | 浮层面板 | dialog / popover / select 面板 / 抽屉 / 通知弹窗（tooltip 属小面，用 `lg`） |
| `--radius-full` | 999px | 药丸 / 圆形 | badge、chip、分段控件、图标按钮 |

### 4.2 三层结构：层深决定半径，不是元素种类

```
浮层 16px
└─ 容器 14px（padding 12–16px）→ 子元素 max(0, 14 − 12..16) = 0–2px，即「内层几乎直角」
   └─ 控件 10px（控件不参与内缩：它和外层边缘通常不平行，或在容器内部留足 margin）
```

- **控件永远 10px / 8px 两档**，不因为放在 14px 容器里就跟着内缩——控件有自己的高度和形态。
- **内层容器（有背景或描边、边缘与外层平行）才套 `r_inner = r_outer − d`**。
- 一条链上最多两级嵌套需要算半径；第三级通常已经是控件或 `full`。

### 4.3 光学修正

- **同半径在不同尺寸上感知不同**：小元素（≤ 24px）给 10px 会显得「过圆」，给 6–8px 才像圆角矩形；大面板给 10px 反而显得「太方」。
- **相邻两个圆角会「打架」**：两个圆角矩形之间的间距小于 `2 × 半径 × 0.3` 时，视觉上角会互相咬。经验值：**卡片间距 ≥ 8px**，按钮组内部 gap ≥ 4px。
- **描边 + 圆角**：`rgba` 半透明 1px 描边在弧线上抗锯齿更明显，浮层保留 `1px` 边界（本项目 `--border` 已是 0.068–0.072 alpha），不要只靠阴影。
- **阴影跟随圆角**：光晕/投影的内侧扩散半径不要小于圆角，否则会出现「方影子兜圆角」的错位。

---

## 5. 和本项目 Fluent 基调的关系（重要，别盲从）

视频是「通用质感」教程，默认没有既定设计系统。本项目不是——**Heimdall 的基调是 WinUI 3 / Fluent 2**，其原生控件圆角比现在这套更小（控件级大致 4px、浮层级大致 8px），风格偏方正克制；本项目已经自定义放大到 10/14，属于「更柔和的 Fluent」。

因此对两条原则的分级采用：

| 原则 | 采用度 | 理由 |
|---|---|---|
| **等距内缩（同心圆角）** | **全站强制（P0）** | 与风格无关，纯几何一致性；不采用就是 bug 级的不整齐 |
| **连续曲率（超椭圆）** | **限定表面使用（P3，点睛）** | 全站铺开会把 Fluent 方正感拉成 iOS 味，反而破坏产品辨识度 |
| 超椭圆的具体落点 | 仅 `--radius-xl`(14) / `--radius-2xl`(16) 的**静态大面**：card、dialog、popover、抽屉、设置分区 | 这些面上方圆弧与直边的切点最长，折痕最明显，收益最大 |
| 不用超椭圆的地方 | 按钮、输入框、下拉项、badge、`rounded-full` 元素 | 半径小（≤10px），差异不可见；`full` 会变形 |
| `K` 取值 | `1.15–1.3`（默认 `1.25`） | 只是「顺手了一点」，不改变 Fluent 气质；`squircle`(2) 属于图标级，本产品不用 |
| 安装器向导 | 只用同心规则，**不用** `corner-shape` | macOS 走 WKWebView（Safari 内核）不支持，会两边不一致（见 6 节） |

**判断口径**：如果某处改造的收益只能靠「看起来更像 iOS」来解释，就不做；如果能用「内外同心 / 留白均匀 / 拐角无折痕」解释，就做。

---

## 6. 兼容性与降级

| 环境 | `corner-shape` | 说明 |
|---|---|---|
| Chrome / Edge 139+ | 支持 | 本项目 Electron 42 内置 Chromium 远高于 139，**主界面可用**；但请在运行时用 `CSS.supports('corner-shape', 'squircle')` 复核，不要写死在假设里 |
| Windows 安装器（WebView2） | 取决于系统 Edge 版本 | Win10/11 上 WebView2 是常青版 Edge，一般 ≥139；仍按「可降级」设计 |
| macOS 安装器（WKWebView） | **不支持** | Safari 内核尚未实现，只会显示普通圆角 |
| Safari / Firefox（含任何网页端预览） | 不支持 | 忽略该行，按 `border-radius` 渲染 |

降级判定：

- **安全降级**（推荐）：形状本身就是「圆角」，只是没那么顺——不支持时无人察觉，无需 `@supports`。
- **不安全降级**：设计依赖 shape 本身（`bevel` 菱形标签、`notch` 缺口），必须 `@supports (corner-shape: squircle)` 包一层，并提供替代画法。
- 已知限制：`border-radius` 为 0 时该属性无效；对角的形状互相重叠时浏览器会**约束**取值（结果可能比你写的半径小）；内容区仍是矩形，凹陷形状必须留 padding。

参考来源：

- MDN `corner-shape`：https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/corner-shape
- `<corner-shape-value>` 与各关键词等价关系（含兼容表）：https://docs.w3cub.com/css/corner-shape-value
- 关键词 ↔ `superellipse()`、`n = 2^K`、降级与陷阱：https://blog.openreplay.com/zh/超椭圆-斜面-css-corner-shape/ 、https://richi.codes/article/2026-11-12-css-corner-shape-squircles-scoops-and-notches
- 规范：CSS Borders and Box Decorations Module Level 4

---

## 7. 落地配方（Tailwind v4）

### 7.1 令牌（`gui/src/index.css` 的 `@theme`）

```css
@theme {
  --radius-xs: 4px;
  --radius-sm: 6px;
  --radius-md: 8px;
  --radius-lg: 10px;   /* 原 12px */
  --radius-xl: 14px;
  --radius-2xl: 16px;  /* 原 18px */
}
```

注意：这会改变现存 `rounded-lg`（11 处，12→10）与 `rounded-xl`（6 处，仍 14）的实际观感，属预期收口，必须在同一改动里逐个核对（尤其 `select` 面板、`popover` 面板和 `index.css:288` 的手写 `border-radius: 12px`）。`:root` 里的旧变量 `--radius: 0.5rem` 已无消费方，可删。

### 7.2 同心工具类（Tailwind v4 `@utility`）

```css
/* 容器：声明自身半径，并把「内层该用的半径」下发给子元素 */
@utility r-contain {
  border-radius: var(--r-contain, var(--radius-xl));
  --r-child: max(0px, calc(var(--r-contain, var(--radius-xl)) - var(--nest-gap, 12px)));
}

/* 内层：只读取父级下发的值，不再自己拍数字 */
@utility r-child {
  border-radius: var(--r-child, var(--radius-md));
}
```

用法（子元素必须有背景/描边才用 `r-child`）：

```html
<section class="r-contain border border-border bg-card p-3">      <!-- 外 14px，gap 12 -->
  <div class="r-child border border-border/70 bg-surface-recessed/60 p-2.5">…</div>
  <!-- 14 − 12 = 2px：几乎直角，正确 -->
  <input class="rounded-lg border border-input …" />              <!-- 控件 10px，不内缩 -->
</section>
```

若容器的 padding 不是 12px，用内联变量覆盖：`style={{ "--nest-gap": "16px" }}`（对应 `p-4`，此时内层 `14 − 16 < 0` → 取 0）。

### 7.3 连续曲率工具类

```css
@utility corner-continuous {
  corner-shape: superellipse(var(--corner-k, 1.25));
}
```

只在 `.r-contain` 或浮层根节点上叠加：`<section class="r-contain corner-continuous …">`。
需要临时对比时在 DevTools 里改 `--corner-k`，不要散写 `superellipse(1.4)` 这类魔法数。

### 7.4 迁移策略

不要一次性全局替换。按第 9 节顺序，一类组件一个 PR，`npm run check && npm test` 通过即算完成一个单元；每类改完用 `npm run gui` 在隔离 dev 环境（`.dev-data/`）实机看一遍深浅色。

---

## 8. 现状盘点（事实，开工前复核）

清点范围 `gui/src`（`.tsx/.ts/.css`）：

- 圆角相关声明 **224 处**：`rounded-full` **129 处**；数值圆角 **95 处**，其中**硬编码 px 71 处、共 14 种取值**（`2/3/4/5/6/7/8/9/10/11/12/13/14/16px`），令牌仅 **24 处**（`lg` 11、`xl` 6、`md` 5、`sm` 2）。
- 结论一：**没有标尺**。`14px` 同时存在 `rounded-[14px]`（19 处）和 `rounded-xl`（6 处）两种写法；`12px` 既有 `rounded-lg` 又有 `rounded-[12px]`。
- 结论二：**浮层半径有四种**——tooltip `10px`、`select` 面板 `12px`、popover / dialog `14px`、远程通知弹窗 `16px`。同类浮层不同角，是当前最容易被感知的不整齐。
- 结论三：**同心规则基本没遵守**。典型：
  - `components/inbox-settings-section.tsx`：外层 `14px` + `px-5`（20px），内层图标容器 `9px`、按钮 `8px`、路径芯片 `7px` → 按公式应接近 `0`。
  - `pages/application-page.tsx`：外层 `14px` + `p-5`（20px），内层 `10px / 9px / 7px`。
  - `components/upstream-drawer.tsx`：外层 `12px`，内层 `full`（可接受，药丸不参与）。
- 正面参照：`components/ui/button.tsx` 的半径随高度递增（`6.5→8`、`7.5→9`、`8→10`、`9→11`），方向对，只是档位需要收到 `8 / 10` 两档。
- 安装器另一套：`crates/heimdall-installer/src/ui/wizard.html` 有 `6/8/10/11px + 999px` 六处，与主界面不同源，需要单独对齐（且不能用 `corner-shape`）。

复核命令（PowerShell，在仓库根）：

```powershell
# 全部圆角写法（按值聚合）
$m=@{}; Get-ChildItem gui\src -Recurse -Include *.tsx,*.ts,*.css | ForEach-Object {
  $t=Get-Content $_.FullName -Raw
  foreach($x in [regex]::Matches($t,'rounded-\[(\d+(?:\.\d+)?)px\]')){$k='px'+$x.Groups[1].Value; $m[$k]=1+$m[$k]}
  foreach($x in [regex]::Matches($t,'rounded-(sm|md|lg|xl|2xl)\b')){$k='token-'+$x.Groups[1].Value; $m[$k]=1+$m[$k]}
  foreach($x in [regex]::Matches($t,'rounded-full')){$m['full']=1+$m['full']}
}; $m.GetEnumerator()|Sort-Object Value -Descending|Format-Table

# 找「容器 + 大 padding + 小内圆角」的疑似违例
Select-String -Path gui\src\**.tsx,gui\src\*.tsx -Pattern 'rounded-\[14px\].*\bp-5\b'
```

---

## 9. 执行顺序（给接手的 Agent）

| 阶段 | 内容 | 判定通过 |
|---|---|---|
| **P0 统一标尺** | 把第 7.1 的 6 档令牌落进 `@theme`；把 71 处硬编码 px 归并到令牌（`14→xl`、`10→lg`、`8→md`、`6→sm`、`4→xs`、`2/3/5/7/9/11/13` 就近归并）；删 `--radius: 0.5rem` | 全仓不再出现 `rounded-[Npx]`；`npm run check` 通过 |
| **P1 同心修正** | 按第 8 节的违例清单，把「容器 + 内层卡」改成 `r-contain` / `r-child`；内层间距不足时先调 padding，再调半径；只有带背景/描边的内层才处理 | 任意两层嵌套的 `r_inner = r_outer − d`，肉眼在 45° 方向无「顶角」 |
| **P2 浮层层级** | 面板类浮层（select / popover / dialog / 抽屉 / 通知弹窗）统一到 `--radius-2xl`(16)；tooltip 归入「小面」用 `--radius-lg`(10)；`index.css` 手写的 `.popover-panel` `12px`（`:288`）→ 16、`.vllm-thinking-pill::after` `6px`（`:402`）→ 10 | 面板类同角；tooltip 不再与面板混值；阴影内扩 ≥ 半径 |
| **P3 连续曲率** | 给 card / dialog / popover / 抽屉根节点加 `corner-continuous`，`--corner-k: 1.25`；`@supports` 不需要（安全降级） | 深浅色、1x/2x 缩放下切点无折痕；不支持的预览环境外观不劣化 |
| **P4 安装器对齐** | `wizard.html` 的 6 处圆角映射到同一套档位（控件 10、卡片 14、药丸 full），**不加** `corner-shape` | Windows / macOS 两端外观一致 |
| **P5 复盘** | 更新本文档的「现状盘点」数字，把新违例记进第 10 节 | 数字与代码一致 |

每阶段结束：`npm run check`、`npm test`；GUI 改动跑 `npm run gui:build`；涉及 Electron 生命周期不涉及。

---

## 10. 审查清单（逐条问）

1. **这个圆角，是从 6 档里取的吗？** 出现 `rounded-[7px]` 这类就是没取。
2. **它是内层吗？** 是内层、且与外层边缘平行，且自己有背景/描边 → 必须 `r_inner = r_outer − d`。
3. **`r_outer − d < 0` 怎么办？** 取 0；想保留柔边就 2–4px；或加大外层半径。
4. **内容是矩形吗？** `padding ≥ 0.3r`，最好 `≥ r`。
5. **是药丸/圆形吗？** 用 `full`，不参与同心，也不加 `corner-shape`。
6. **是同一类浮层吗？** 面板类（select / popover / dialog / 抽屉 / 通知）必须同为 16；tooltip 属「小面」用 10，不要和面板混成一个值。
7. **这个面够大吗（≥10px 半径）？** 不够大就不要动 `corner-shape`。
8. **加了 `corner-shape` 后观感变「方」了吗？** 半径 `+1–2px` 或 `K` 降到 1.2。
9. **相邻卡片间距够吗？** ≥ 8px，否则圆角互相咬。
10. **有 `overflow: hidden` 又给内层设了圆角吗？** 双层裁剪会出现「回」字描边，去掉内层圆角。
11. **在动 `corner-shape` 的过渡吗？** UI 里不做形态 morph。
12. **安装器也改了吗？** macOS 侧不支持 `corner-shape`，规则与主界面保持「同心一致、曲线不求一致」。

---

## 11. 验收标准

**可量化**

- `rounded-[Npx]` 硬编码 = **0 处**；数值圆角全部来自令牌。
- 任意「容器 → 内层卡」链路满足 `|r_inner − max(0, r_outer − d)| ≤ 1px`。
- 面板类浮层半径唯一 = `16px`；tooltip = `10px`；全站浮层不得出现第三种值。
- `corner-shape` 只出现在半径 ≥ 14px 的静态表面，且 `K ∈ [1.15, 1.3]`。
- 圆角档位总数 ≤ **6**（不含 `full`）。

**流程**

1. `npm run check`、`npm test`；`gui/` 改动补 `npm run gui:build`。
2. `npm run gui`（隔离 dev 环境）实机走：应用页、上游页、日志页、用量页、收件箱、设置弹窗、下拉、tooltip、远程通知弹窗、深浅色各一遍。
3. 截图对比：同一窗口 100% 与 200% 缩放下各截一张，看拐角留白是否均匀、切点是否有折痕（1x 下差异最明显）。
4. 降级验证：DevTools 里删掉 `corner-shape` 声明，确认界面不劣化（说明只是增强）。
5. 安装器：`npm run dist:windows:dir` 后手动走一遍向导，看圆角与主界面是否同源。

**评审口径**：不接受「我觉得圆了一点」。每条改动要能对应到第 2 节的公式、第 3 节的 `K`，或第 4 节的某条光学阈值。

---

## 12. 红线（不可违反）

1. **不要全站铺 `corner-shape`。** 半径 ≤ 10px 的控件加了只有开销、没有收益，还会把 Fluent 气质拉成 iOS。
2. **不要给 `rounded-full` 元素加 `corner-shape`。** 圆形会变成方圆角，等于把设计改坏。
3. **不要用 `clip-path` 替代 `corner-shape`。** `clip-path` 会连边框和阴影一起切掉，`corner-shape` 才能让描边/阴影/背景跟随。
4. **不要为了「同心」去改布局间距。** 公式的输入是间距，间距是布局决策；只能反过来由间距推半径（必要时调大外层半径），不能为了让公式好看就改 padding。
5. **不要给内层重复圆角后又 `overflow: hidden`。** 双裁剪在大半径下会出现 1px 白边/黑边。
6. **不要在 hover / 展开动画里改圆角或 `corner-shape`。** 逐帧改曲线会持续重绘，Electron 里直接掉帧。
7. **安装器（WKWebView 侧）不得依赖 `corner-shape`。** macOS 与 Windows 会明显不同步。
8. **保留 Fluent 的克制。** 圆角是层级信号，不是装饰；宁可所有面都用 14，也不要每个面一个数字。

---

## 13. 附录：视频原始要点（溯源用）

作者文案逐条还原（保留原表述）：

1. 「让圆角变得规整与连续的焚决」——嵌套卡片、表单里，外层一个圆角、里层一个圆角，各自单独设置，叠在一起就容易显得别扭。
2. 解法一「等距内缩」：表单、嵌套卡片每一层都遵守「内圆角 = 外圆角 − 间距」，内外共用一个圆心，嵌套再多层也整齐。
3. 解法二「连续圆角」：普通圆角和直边相接的地方有一道折痕，超椭圆过渡更顺，接近 iOS 的圆角。
4. 代码：`border-radius: 32px; corner-shape: superellipse(1.25)`，并强调「这个值可以换」。
5. 兼容性注解：`corner-shape` 目前只有 Chrome、Edge 139+ 支持，Safari 和 Firefox 会忽略这一行、显示普通圆角，不影响使用，只是效果会有一点差别。

原始链接：`https://v.douyin.com/hAe-3UJbpg8/`（合集《999 个小技巧，让你 Vibe 的产品更有质感》第 004 期）

**相关文档**

- `docs/ui-motion-design-principles.md`：同一来源系列（动效），本项目的动效基准；本文与其共享「先建原则、再收 token、最后逐文件迁移」的方法论。
- `AGENTS.md`：改造前先看成熟产品（WinUI / Fluent Design、iOS HIG、VS Code）如何解决同一问题，再适配 Heimdall。
- `crates/heimdall-installer/src/ui/wizard.html`：安装器向导，圆角规则需与主界面同源（但不使用 `corner-shape`）。
