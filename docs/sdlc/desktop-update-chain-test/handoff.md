# Heimdall 生产版自动更新链路 · 全链路实机测试（交接记录）

## 目标
对本机正在使用的生产版 Heimdall 跑一遍真实自动更新链路，验证 0.26.0 → 0.29.0
（新安装器 + 界面重绘）能否在生产环境跑通：
**软件内检查更新 → 下载安装包 → 新安装器静默安装并重启 → 重启后新版本界面正常加载**。
全程走 GUI / 鼠标模拟真实用户，不用命令行代替更新动作；后台运行、不抢占用户鼠标。

## 当前阻塞（本次会话未能进入 Heimdall 更新界面）
computer use 后端被隔离在独立的 RDP 影子会话，碰不到主会话里正在运行的实例。

证据（均为本机实测）：
- 进程会话归属：生产版 Heimdall 4 个进程全部在 **SessionId 1**（PID 22360 主进程，父进程 11764；子进程 22000 gpu、22028 network、26456 renderer；2026-12-24 10:54 启动）。
- CU 后端：GcuRuntimeService（PID 26888）、node worker（PID 32452）在会话 1；AX 控制器 AxService（PID 35480）在 **SessionId 2**，其父进程 pip_main.exe（PID 38344）。SDK 日志：`pip_main_20261229.log` 行 42 “Shadow session binding finished, session id: 2”。
- 影子会话内可枚举到自己启动的记事本（PID 6896，标题带 `[AIEP:_AIEP_383440] ... [AIEP]` 标记），但对 Heimdall exe 路径 / PID 22360 的 `listWindows` 一律返回空数组。
- `gcu.switchDesktop('main')`（主桌面抢占）多次重试全部 `DEADLINE_EXCEEDED / dispatch_status=uncertain / replay_safe=false`；主会话上没有待确认的接管/授权弹窗。
- 在影子会话 `launchApp` 启动打包版 exe 后，没有产生任何 SessionId 2 的 Heimdall 进程：第二个实例被主会话持有的单实例锁挡掉（Electron `app.requestSingleInstanceLock()`，`gui/electron/main.ts:1407`；拿不到锁直接 `app.quit()`）。
- 结论：这是自动化后端的会话隔离/接管桥接限制，**不是 Heimdall 更新链路本身报错**。尚未触达更新界面，因此更新链路尚未被实机验证。

## 环境事实
- 安装目录：`D:\App\Heimdall\Heimdall\Heimdall.exe`（exe 版本信息 ProductVersion 0.26.0.0；运行时 `currentVersion` 以 UI badge / 关于页为准）。
- 旧安装：Inno Setup，`D:\App\Heimdall\Heimdall\unins000.exe`；收据 `D:\App\Heimdall\install-receipt.json`（version 0.1.0 占位）。根目录 `app.asar` 内容为标记串 `asar-v2`；备份目录 `D:\App\Heimdall\.heimdall-backup-1797748894073501500\Heimdall.exe`。
- 生产数据目录：`D:\AppData\heimdall`（config.json、logs/、usage/、router.pid、lockfile）；Electron 指针文件 `C:\Users\tang\AppData\Roaming\Heimdall\data-location.ini` → `DataDirectory=D:\AppData\heimdall`。
- 更新日志：`D:\AppData\heimdall\logs\router-YYYY-MM-DD.log`；updater 事件复用同一日期日志。
- 发布源：GitHub `landfallbox/heimdall`；资产名前缀 `heimdall-Setup-<version>.exe`；最新 release **0.29.0**（资产 `heimdall-Setup-0.29.0.exe`，latest.yml 记录 size 121083450，releaseDate 2026-12-27T07:56:26.877Z）。仓库源码版本同为 0.29.0。
- 网络：更新器走本机配置代理（FlClash `http://127.0.0.1:7890`）；GitHub API 可能 403 限流，有 latest.yml → API 三级兜底。
- 源码版本：`D:\code\projects\heimdall\package.json`。

## 重启后继续的检查清单（主会话接管已生效时）
1. 先确认 CU 已附着主会话：`gcu.listWindows('D:\\App\\Heimdall\\Heimdall\\Heimdall.exe')` 能看到 Heimdall 主窗口（标题 `Heimdall`）；看不到则仍是影子会话，先解决接管，不要重复重试。
2. 绑定主窗口，`getState({screenshot: true})` 观察界面；版本 badge 在标题栏（`gui/src/components/winui-shell.tsx` 的 `VersionUpdateBadge`）。控制器：`gui/src/app-controllers.ts` 的 `useUpdateController`。
3. 触发检查更新：标题栏 badge / 菜单上的“检查更新”。观察状态流转：idle（版本号 / Check updates）→ checking（Checking…）→ available（下载按钮）→ downloading（进度 + 暂停）→ downloaded（Restart to install）。
4. 下载 0.29.0：记录进度、速度；注意空闲 30s 会判 stalled 取消（`DOWNLOAD_IDLE_TIMEOUT_MS`）。断点续传依赖 `.part` 分片与 etag/lastModified。
5. 安装：点击“Restart to install”。Windows 分支 spawn 安装器，参数 `--update --silent`（`WINDOWS_UPDATE_INSTALLER_ARGS`），detached；等待 spawn 成功后 500ms `app.quit()`，安装器等旧进程退出后事务性替换文件，再拉起新版本，失败则回滚。
6. 重启后验证：新版本号、界面重绘是否正常加载、主窗口/路由/托盘可用；核对进程路径仍在 `D:\App\Heimdall\Heimdall\`。
7. 失败时按 updater 事件定位：`updater_check_started / completed / download_started / resumed / completed / paused / failed / install_started / install_failed`，读 `D:\AppData\heimdall\logs\` 当日日志。

## 源码指针
- 更新器：`gui/electron/updater.ts`（Windows 手动解析 release、下载/续传/sha512 校验、安装器拉起）；`gui/electron/updater-release.ts`（release/资产解析兜底）。
- 新安装器 crate：`crates/heimdall-installer/`（cli / engine / transaction / processes / legacy / receipt / safety / shortcuts / workspace / ui）。
- 单实例锁：`gui/electron/main.ts:1407`；数据目录定位：`gui/electron/data-location.ts`。

## 历史更新记录（日志侧）
- 2026-12-17：0.26.0 → 0.27.1 成功（安装包 132,764,663 字节，约 717s 下载，安装并重启成功）。
- 2026-12-28：一次 0.27.1 下载因空闲超时被取消（stalled and cancelled）。
- 2026-12-23/24 检查时仍显示 currentVersion 0.26.0。

## 备选路径（若主桌面接管在本客户端不可用）
- 退出主会话的 Heimdall 释放单实例锁后，在影子会话拉起同版本打包版再跑更新链路；更新完成后生产安装目录同样会被升到 0.29.0。
- 或先做静态链路排查：通读 updater + 新安装器源码，结合历史日志列升级卡点与修复方向（不触碰正在运行的实例）。
