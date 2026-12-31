# Heimdall 生产版更新链路实机测试报告（2026-12-29）

> 目标：以本机正在使用的生产版（0.26.0）为对象，验证升到 0.29.0（新 Rust 安装器 + 界面重绘）的全链路：
> 应用内检查更新 → 下载安装包 → 安装器替换旧版 → 新版启动并加载界面。
> 全程 GUI / 鼠标模拟真实用户；命令行仅用于只读核验与日志取证。

## 1. 环境与基线（实测）

| 项 | 值 |
| --- | --- |
| 运行中旧版 | 0.26.0.0（ProductVersion 0.26.0.0），4 个 `Heimdall.exe`：主 PID 22360（`--hidden`）、gpu 22000、network 22028、renderer 26456 |
| 安装目录 | `D:\App\Heimdall\Heimdall\`（旧 Inno Setup，`unins000.exe`） |
| 数据目录 | `D:\AppData\heimdall`（约 177 MB，config.json / logs / usage / router.pid / 缓存等） |
| 指针文件 | `%APPDATA%\Heimdall\data-location.ini` → `DataDirectory=D:\AppData\heimdall` |
| 旧 closeBehavior | `tray`（关窗即隐藏到托盘，不退出）；startAtLogin=true |
| 代理 | FlClash `127.0.0.1:7890`（系统代理开启） |
| 目标版本 | 0.29.0（`package.json`）；安装包 `heimdall-Setup-0.29.0.exe`，121,083,450 字节 |
| WebView2 Runtime | 159.0.4402.78（在位，向导可渲染） |

安装包校验：SHA-512 与 `latest.yml` 记录一致（base64 匹配），大小一致。

## 2. 链路执行结果（分步）

| 步骤 | 结果 | 说明 |
| --- | --- | --- |
| ① 应用内“检查更新” | ❌ 失败 | Settings → Updates 显示 `v0.26.0 · Check failed`；当日 router 日志连续 3 次 `updater_check_started` 后约 0.9–1.2s `updater_check_failed`，错误 `GitHub API rate limit exceeded. Please try again later.`。代理可达（release/latest、latest.yml 经代理 200），仅 `api.github.com` 返回 403。 |
| ② 手动下载安装包 | ✅ 成功 | 外部 Chrome（走系统代理）打开 release 页；内置浏览器未走代理打不开 GitHub。资产列表因 API 403 停在 Loading，直链下载成功。 |
| ③ SmartScreen 放行 | ⚠️ 拦截后手动放行 | 安装包**未签名**（发布者未知），SmartScreen 弹“Windows 已保护你的电脑”，需“更多信息 → 仍要运行”。 |
| ④ 安装器向导渲染 | ✅ 正常 | WebView2 向导打开；正确识别旧安装目录 `D:\App\Heimdall\Heimdall\` 与旧数据目录 `D:\AppData\heimdall`；快捷方式/安装后启动勾选正常。 |
| ⑤ 安装器关闭旧版 | ❌ 失败 | 见 §3。4 个旧进程未被终止。 |
| ⑥ 事务替换文件 | ❌ 中断 | 备份 `resources/app.asar` 时 OS 32（文件占用），中止并回滚；旧文件未被破坏。 |
| ⑦ 新版启动 / 界面验证 | ⏳ 未到达 | 被 ⑤⑥ 阻断。 |

## 3. 失败取证

安装器日志：`%TEMP%\Heimdall\installer-20261229-121406-8824.log`

```
04:14:06 installer.start            mode=wizard
04:14:31 install.start             update=false installDir=D:\App\Heimdall\Heimdall\ dataDir=D:\AppData\heimdall
04:14:33 processes.closing         pids=[22360, 22000, 22028, 26456]
04:14:38 install.failed            code=21 INSTALL_FAILED
  "backup D:\App\Heimdall\Heimdall\resources/app.asar: 另一个程序正在使用此文件，
   进程无法访问。 (os error 32) (file in use? close Heimdall and retry)"
```

- 关闭动作 33.780 发起，4.141 后（约 4.36s）即判失败；4 个旧进程始终存活。
- 事务 staging/backup 已 `discard()`，安装目录无残留 `.heimdall-staging-* / .heimdall-backup-*`；旧版可运行。

## 4. 根因分析

### 4.1 安装器没能终止托盘模式的 Electron（主因）
`crates/heimdall-installer/src/processes.rs::request_close_impl`：

1. Restart Manager `RmShutdown`（礼貌关闭）只向 GUI 进程发 WM_CLOSE；本应用 `closeBehavior=tray`，`gui/electron/main.ts::handleWindowClose` 收到关窗后只是 `window.hide()` 隐藏到托盘，进程不退出。
2. 礼貌关闭返回成功（0）后，代码**立即 return**，既没有等待进程真正退出，也没有升级到 `RmForceShutdown`（强制结束）：
   - `processes.rs:247-249`：`if graceful == 0 { return report; }`
   - 强制路径（`RmForceShutdown`）只有在礼貌关闭返回非 0 时才进入；等待宽限也只取 `min(timeout, 3s)`。
3. 关闭报告里的 warning 没有作为硬失败上抛，安装流程继续往下走。

### 4.2 占用锁探测只覆盖主 exe，未覆盖 app.asar（放大故障的设计缺口）
`crates/heimdall-installer/src/transaction.rs::wait_for_target_unlocked` 只探测 `Heimdall.exe`（`MAIN_EXECUTABLE`）能否 rename。
- 主 exe 在 Electron 启动后通常不被独占锁定，rename 探测可以通过；但 `resources/app.asar` 被主进程/渲染进程内存映射持有。
- 于是“主 exe 已解锁”探测通过 → 进入 `commit_file` 备份 `app.asar` 时才撞到 OS 32，以 `INSTALL_FAILED(21)` 失败，而不是在提交前明确判定“仍在使用中（FILES_IN_USE=10）”。
- 引擎 `engine.rs:517` 的 `wait_for_target_unlocked(MAIN_EXECUTABLE, 10s)` 因此没有拦住。

### 4.3 附带观察（非阻断）
- **签名**：0.29.0 安装包无 Authenticode 签名，SmartScreen 默认拦截；发布者未知。
- **向导版本号**：向导顶部显示 `v0.1.0`，取自安装器 crate 的 `CARGO_PKG_VERSION`（workspace `[workspace.package] version = "0.1.0"`），并非应用版本 0.29.0（`host.rs:174` 把 `CARGO_PKG_VERSION` 传给向导）。应展示 payload/manifest 里的应用版本。
- **`update=false`**：引擎以“是否存在新版收据”判断升级；旧 Inno 安装没有新格式收据，故记为 fresh install，失败码走 `INSTALL_FAILED` 而非 `UPDATE_FAILED`，不影响功能但影响错误归类。
- **旧 Inno 卸载器**：`legacy.rs::run_inno_uninstaller` 用 `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART` 阻塞运行；本次未走到该步骤，待复测验证。

## 5. 建议修复方向（按优先级）

1. **安装器强制收尾进程（processes.rs）**
   - 礼貌关闭后轮询 PID 存活状态，宽限期内未退出即 `RmForceShutdown`（TerminateProcess），无论礼貌关闭 RM 返回值是否为 0；强制后再轮询确认全部退出。
   - 把残留 PID 作为失败/警告明确上抛；只要仍有目标进程存活，就不进入文件替换。
2. **提交前对全部被占用文件做锁探测（transaction.rs / engine.rs）**
   - 探测集合不只 `Heimdall.exe`，至少包含 `app.asar` 与关键 dll/pak；任一文件无法 rename/备份即前置返回 `FILES_IN_USE(10)`，给出“请先关闭 Heimdall”的明确提示，而不是在备份中途 OS 32。
3. **应用侧可被可靠关停的信号（参考 electron-updater）**
   - 托盘行为会拦截 WM_CLOSE；安装器不应依赖窗口关闭消息。成熟做法：更新助手在超时后直接结束进程，或应用监听一个专用退出信号/命名事件触发 `quitApplication()`。
   - 参考：electron-updater 的 `spawnUpdateHelper` 由独立助手在应用退出后再替换文件，不依赖 WM_CLOSE 被遵守。
4. **发布流水线加 Authenticode 签名 + 时间戳**，消除 SmartScreen 拦截与信誉风险。
5. **向导版本号改取应用版本**（manifest / payload 版本），不要用安装器 crate 版本。
6. ~~应用内更新器兜底~~（0.29.0 已验证）：复测中 0.29.0 检查更新 `source=releases-latest`、`result=not-available`，在 API 限流时能走 latest.yml 兜底；旧 0.26.0 的兜底缺失问题在新版已不复现。

## 6. 复测待办（手动退出旧版后）

- 通过托盘“Exit”或退出动作关闭 4 个旧进程，确认 `app.asar`/exe 释放。
- 在失败向导点“重试”，观察：payload 校验解压 → 旧 Inno 卸载器静默执行 → 文件提交 → 收据/快捷方式/指针写入 → 新版拉起。
- 拉起后核对：进程路径仍在 `D:\App\Heimdall\Heimdall\`、版本 0.29.0、界面重绘正常、数据目录与配置保留。
- 若再次失败，取 `%TEMP%\Heimdall\installer-*.log` 与 `D:\AppData\heimdall\logs\` 当日日志定位。

## 7. 当前产物与安全状态（复测后更新）

- 生产机已替换为 0.29.0（安装目录 `D:\App\Heimdall\Heimdall\`，数据目录 `D:\AppData\heimdall` 保留，配置/厂商/路由/API key 未丢失）。
- 0.29.0 界面可加载，但**路由进程尚未能启动**（§4.4），当前处于 Standing by、4000 未监听；源码修复已落地（§9），需重新打包复测。
- 下载的安装包保留在 `C:\Users\tang\Downloads\heimdall-Setup-0.29.0.exe`（已校验）。
- 配置注意：测试中为退出旧版把 `app.closeBehavior` 由 `tray` 改为 `exit`；若用户偏好托盘，需在新版设置里改回。

## 8. 复测结果（手动退出旧版后，第二次安装）

- 为退出旧版：Settings 把关闭行为由 tray 改为 exit，关窗触发 `quitApplication`，4 个旧进程全部退出。
- 向导点“重试”（先回到初始表单，再点“立即升级”）：`04:20:01 install.start` → `04:20:04 install.completed`，installDir/dataDir 保留，`migratedData=false`，`warnings=[]`。
- 新版拉起 5 个 `Heimdall.exe`，路径仍在 `D:\App\Heimdall\Heimdall\`。
- 核验：
  - `Heimdall.exe` ProductVersion **0.29.0.0**；新 `heimdall-uninstall.exe`、`install-receipt.json`；`resources/bin/` 含 `heimdall-router.exe`（5,278,208）、`heimdall-native.exe`（356,864）、`node.exe`；旧 `unins000.*` 已移除。
  - 界面重绘正常：badge **v0.29.0**；Home 页 Local Gateway、Port 4000、API key（掩码保留）、Chat/Responses/Embeddings 端点；VS Code 自动同步保留；Live Model Routing Flow **32 routes**、**Providers 9**，路由与厂商映射保留。
  - 0.29.0 自带更新器检查正常：`updater_check_completed`，latestVersion 0.29.0 / currentVersion 0.29.0，`source=releases-latest`，`result=not-available`（已能走 latest.yml 兜底，不再被 API 403 卡死）。
- 阻断点：点 Start 后路由未启动、4000 未监听，见 §4.4。

## 4.4 路由进程启动 ENOENT（新版运行时阻断，已定位并修复）

**现象**：新版界面正常，但点 Start 后 router 日志：
`router_start_failed: Router process could not start: spawn D:\App\Heimdall\Heimdall\resources\bin\heimdall-router.exe ENOENT`；无 `heimdall-router.exe` 进程，4000 未监听。

**取证**：
- 二进制健康：PE x64、MZ/头有效；依赖 `vcruntime140.dll`、UCRT、kernel32、ws2_32、crypt32、secur32、bcryptprimitives；System32 下 CRT 齐全；PowerShell 直接 `Start-Process` 可启动（读不到配置退出码 1，属预期）。
- 路径解析正确：`paths.ts::resolveRouterPath` packaged 候选 = `process.resourcesPath/bin/heimdall-router.exe`，与磁盘一致。
- 受控 Node 探针（spawn 同一 exe，仅改 cwd）：
  - cwd=`resources\app.asar`（虚拟归档目录）→ **spawn ENOENT**，错误信息与应用日志完全一致；
  - cwd=`D:\App\Heimdall\Heimdall`（安装根）→ 成功启动，退出码 1；
  - cwd=`resources`（真实目录）→ 成功启动，退出码 1。

**根因**：packaged 模式 `resolveAppDir()` 落到 `resources/app.asar`（归档虚拟目录，磁盘上不是真实文件夹）；`router-process.ts` 以 `cwd: paths.appDir` 启动子进程，Windows CreateProcess 无法把该 asar 路径作为工作目录 → Node 报 ENOENT。native-helper 子进程未设 cwd（继承主进程真实目录），不受影响。

## 9. 源码修复（已落地，待重新打包复测）

改动：
- `gui/electron/paths.ts`：`Paths` 增加 `childProcessCwd`；packaged 取 `process.resourcesPath`（真实目录），dev 取 `appDir`。
- `gui/electron/router-process.ts:394`：spawn 的 cwd 由 `paths.appDir` 改为 `paths.childProcessCwd`。
- 路由所需配置/数据路径均经 `ROUTER_CONFIG`、`HEIMDALL_DATA_DIR` 等绝对环境变量传入，不依赖 cwd，改用真实目录无功能影响。

待办：
- 本机 `node_modules` 不完整，无法跑 `npm run check` / tsc；需在完整依赖环境复核类型与测试（router-contract、fallback-smoke、electron-lifecycle）。
- 重新打包安装器，覆盖安装后点 Start，确认 `heimdall-router.exe` 拉起、4000 监听、健康检查通过。
- 同批复核 §5 尚未修复的安装器缺陷（托盘进程强制收尾、app.asar 锁探测前置）与签名/向导版本号问题。

## 10. 0.29.1 复测结果（通过）

修复已由 Antigravity 打包为 **0.29.1** 并发布；有问题的 0.29.0 已在 GitHub 下架（安装包直链 404，`latest.yml`/latest 指向 0.29.1）。本地实机复核：

- 安装目录：`D:\App\Heimdall\Heimdall\`，receipt `version=0.29.1`；`Heimdall.exe` ProductVersion 0.29.1；`app.asar` 内含 `childProcessCwd`、不再含 `paths.appDir`（§4.4 修复已进入包）。
- GUI 启动：界面 badge **v0.29.1**；数据/配置保留（32 routes、9 providers、Port 4000、API key、VS Code 自动同步）。
- 点 Start 后：`heimdall-router.exe`（PID 3356）从 `resources/bin` 拉起，**127.0.0.1:4000 正常监听**；router 日志 `router_started`，vendors `Qwen / unname / MRouter / tokenshop`，无 `router_start_failed`；界面状态 **All circuits healthy**，Start 按钮变为 Stop。
- 更新器自检：`currentVersion=0.29.1`、`latestVersion=0.29.1`、`source=releases-latest`、`result=not-available`，兜底链路正常。
- 遗留：`app.closeBehavior` 仍为测试期间改成的 `exit`（原始基线为 `tray`），如偏好托盘可在设置里改回；安装器托盘强制收尾、锁探测前置、签名、向导版本号等 §5 项以 0.29.1 实际打包结果为准，本复测未覆盖全新托盘升级路径。

## 11. 任务栏图标显示兜底图标（排查中）

**现象**：运行中的 Heimdall 任务栏按钮没有显示 Heimdall 图标，疑似回退到默认兜底图标。

**已核对为正常的部分**：
- 安装包内嵌 exe 图标是自定义 Heimdall 图标：在 `Heimdall.exe` 二进制内检索到了 `build/icon.ico` 32×32 PNG 的原始字节（偏移 231,575,152），不是 Electron 自带默认图标。
- 运行时图标 `resources/assets/icon.ico` 有效：7 个尺寸（16/24/32/48/64/128/256，32bpp），与源 `build/icon.ico` 一致。
- 卸载注册表项 `InstallLocation`/`DisplayIcon`/`UninstallString` 均指向正确的嵌套路径 `D:\App\Heimdall\Heimdall\...`。
- 桌面快捷方式目标正确：`D:\App\Heimdall\Heimdall\Heimdall.exe`。

**发现的真实缺陷**：
- 旧 Inno 安装器遗留的 Start Menu 快捷方式 `…\Start Menu\Programs\Heimdall.lnk` 指向**不存在的** `D:\App\Heimdall\Heimdall.exe`（WorkDir `D:\App\Heimdall`），12/23 遗留；新 Rust 安装器没有清理它。本机已临时修复：Target/WorkDir/IconLocation 改回真实 exe。
- 安装器代码清理缺口（`crates/heimdall-installer/src/shortcuts.rs`）：新快捷方式写到子文件夹 `Programs\Heimdall\`，`remove_shortcuts` 只删自己的子文件夹，不清理旧 Inno 留在 `Programs\Heimdall.lnk` 根级的遗留快捷方式；且本次 15:13 安装未在子文件夹生成新的 Start Menu 快捷方式（`write_shortcuts` 行为需复核）。

**待复核/待办**：
- exe 与运行时图标既已确认正常，任务栏仍显示兜底图标时，最可能是就地升级后 **Windows 图标/快捷方式关联缓存陈旧**：完全退出 Heimdall → 重启 `explorer.exe`（或注销/重启）让 shell 重新读取 exe 图标后再启动观察。
- 若重启 Explorer 后仍是兜底图标，再排查 packaged 主进程 `BrowserWindow.icon` 的 nativeImage 是否加载成功（`gui/electron/main.ts:1044`、`resolveAppIconPath`），以及 AUMID（`local.heimdall`）与快捷方式关联。
- 安装器侧：补一条对旧根级 Start Menu 快捷方式（`Programs\Heimdall.lnk`）的清理；复核 Start Menu 快捷方式未生成的原因。

### 影响范围判断（本机 vs 全用户）

- **图标资源（exe 内嵌 ICO、`resources/assets/icon.ico`）**：随安装包分发的二进制内容，本机 0.29.1 已核对为 Heimdall 图标；其他用户装同一 0.29.1 包拿到的是同一份产物。**不是本机特有，也不是普遍缺陷**（发布包是否与本机构建字节一致，建议抽包复核一次）。
- **旧 Inno 遗留的 Start Menu 快捷方式**：属于**升级路径专属**——只有“装过 0.26.0 及更早 Inno 版、再升级到新 Rust 安装器版本”的机器才会有这条遗留快捷方式；全新安装用户没有它。但其根因（安装器不清理旧根级快捷方式）是**安装器代码缺口**，会在每个升级用户机器上复现，直到安装器补上清理逻辑。
- **就地升级导致的 Windows 图标/关联缓存陈旧**：属于 **本机 OS 状态**，不是包缺陷；通常只发生在同路径原地替换，重启 Explorer/注销/重启即可消除。
- **新 Start Menu 快捷方式未在子文件夹生成**：目前仅本机观察到，根因未定；若为向导流程通用缺陷才会影响新安装用户，需干净环境复现确认。
- 区分方法：在干净虚拟机上分别做“全新安装”和“旧版升级”两组对照——全新安装无遗留快捷方式即说明遗留问题仅限升级用户；升级组复现同样问题即属安装器共性。

### Issue 跟踪

- 已在 `landfallbox/heimdall` 提交 Issue **#159**：<https://github.com/landfallbox/heimdall/issues/159>（label: `bug`），含现象、已核对正常项、根因、影响范围、本机临时修复思路与代码修复方向；正文已脱敏（不含 API Key、代理票据、个人路径）。
- 本机临时修复（改回遗留快捷方式 Target/WorkingDirectory/IconLocation）仅为本机规避；安装器代码清理缺口尚未在源码修复，待按 issue 方向由 Antigravity 处理。

### 第二个 Issue：升级时自动收尾运行实例

- 已提交 Issue **#160**：<https://github.com/landfallbox/heimdall/issues/160>（label: `enhancement`）。
- 诉求：旧版生产版正在运行时升级，安装器应自动完成“礼貌关闭 → 轮询 → 强制结束 → 确认退出”，再替换文件；当前必须手动杀进程，否则备份 `app.asar` 撞 OS 32、安装回滚。
- 正文含实测取证、根因定位（`processes.rs` 不强制收尾、`transaction.rs` 锁探测只覆盖主 exe）、建议方案与影响范围；已脱敏。


