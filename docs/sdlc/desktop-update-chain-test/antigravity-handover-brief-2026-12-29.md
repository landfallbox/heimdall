# 委托简报：修复 Heimdall 0.29.0 升级链路缺陷 → 测试 → 打包发布新版本 → 下线 0.29.0

> 目标仓库：`D:\code\projects\heimdall`（GitHub: `landfallbox/heimdall`）。
> 本机已把生产 0.26.0 实机升级到 0.29.0 做全链路测试。完整取证、错误码、日志与文件位置见
> `docs/sdlc/desktop-update-chain-test/chain-test-report-2026-12-29.md`，先读这份报告。
> 注意：当前会话若为独立 worktree，下面两处半成品改动可能不在工作树内，请按“内联补丁”重新落地。

## 一、必须修复的代码缺陷

### 1.【阻断】路由进程 spawn ENOENT（主 checkout 已改了一半，请复核）
- **现象**：打包后点 Start，日志报
  `Router process could not start: spawn D:\App\Heimdall\Heimdall\resources\bin\heimdall-router.exe ENOENT`，
  端口 4000 不监听，`router_start_failed`。
- **根因**：packaged 模式 `resolveAppDir()` 落到 `resources/app.asar`（虚拟归档目录，磁盘上不是真实文件夹）；
  `gui/electron/router-process.ts` 用 `cwd: paths.appDir` 启动子进程，Windows CreateProcess 无法把 asar 路径当工作目录，Node 报 ENOENT。
  受控探针实证：cwd=`app.asar` 复现 ENOENT；cwd=安装根 / `resources` 都能正常拉起。
- **已落地改动（主 checkout 工作区，内联补丁如下，便于在任意 worktree 复现）**：

  `gui/electron/paths.ts`
  - `Paths` 接口增加字段：
    ```ts
    /** Real on-disk directory safe to use as a child-process working directory. */
    childProcessCwd: string;
    ```
  - `getPaths()` 在 `packageRoot` 之后新增：
    ```ts
    // In packaged mode `appDir` resolves inside the virtual `app.asar` archive, which
    // Windows CreateProcess cannot use as a working directory (spawn ENOENT). Use a
    // real on-disk directory for child processes; the router receives all paths via env.
    const childProcessCwd = app.isPackaged ? process.resourcesPath : appDir;
    ```
  - `return { ..., packageRoot, childProcessCwd };`

  `gui/electron/router-process.ts`（约 394 行）
  - spawn 选项：`cwd: paths.appDir` → `cwd: paths.childProcessCwd`。

- **复核要求**：确认该改法妥当；全局排查是否还有其它把 `appDir` 当 spawn cwd 的位置。
  `native-helper.ts`、`updater.ts` 的 spawn 未设 cwd（继承主进程真实目录），不受影响。

### 2.【安装器】没能强制收尾旧进程
- **现象**：旧版 `closeBehavior=tray`，WM_CLOSE 只隐藏到托盘；安装器礼貌关闭 RmShutdown 返回 0 后立即返回，
  既不等待进程退出，也不升级 RmForceShutdown 强制结束，旧进程一直占用文件。
- **文件**：`crates/heimdall-installer/src/processes.rs::request_close_impl`
  （约 247–249 行：`if graceful == 0 { return report; }`）。
- **修复方向**：礼貌关闭后轮询 PID 存活；宽限期内未退出即 `RmForceShutdown` / `TerminateProcess`（不依赖 RM 返回值），再轮询确认全部退出；
  残留 PID 作为失败/警告上抛，只要仍有目标进程存活就不进入文件替换。

### 3.【安装器】锁探测只查主 exe，未覆盖 app.asar
- **文件**：`crates/heimdall-installer/src/transaction.rs::wait_for_target_unlocked`；
  `crates/heimdall-installer/src/engine.rs:517` 只探测 `MAIN_EXECUTABLE`。
- **修复方向**：探测集合至少包含 `app.asar` 与关键 dll/pak；任一文件无法 rename/备份即前置返回 `FILES_IN_USE(10)`，
  明确提示“请先关闭 Heimdall”，不要在备份中途才报 OS 32（`INSTALL_FAILED=21`）。

### 4.【打包】向导版本号错误
- **现象**：向导顶部显示 `v0.1.0`（取的是安装器 crate 的 `CARGO_PKG_VERSION`，Cargo workspace 版本 0.1.0），应显示应用版本 0.29.0。
- **参考**：`crates/heimdall-installer/src/ui/host.rs:174` 把 `CARGO_PKG_VERSION` 传给向导；改为取 payload/manifest 里的应用版本。

### 5.【发布】安装包未签名（附带）
- 安装包无 Authenticode 签名，SmartScreen 默认拦截。暂无证书则先记为待办；有证书则在发布流水线补签名 + 时间戳。

## 二、已验证正常，注意不要回归
- 0.29.0 界面重绘加载正常；数据目录、厂商、路由映射、API key、端口配置均保留。
- 新版更新器在 GitHub API 限流时能走 `latest.yml`（`source=releases-latest`）兜底，`not-available` 判断正确。

## 三、验收与发布要求
1. 补齐依赖后按 `AGENTS.md` 验证清单跑：
   `npm run check`、`npm test`、`cargo test --workspace`、`cargo clippy --workspace --all-targets -- -D warnings`、`npm run test:electron`。
2. 本地实机复测：重新打包 Windows 安装器，覆盖安装后点 Start，确认 `heimdall-router.exe` 拉起、4000 监听、健康检查通过、能完成一次真实请求；
   再专门验证一次对**托盘模式旧版**的升级（确认缺陷 2、3 已修）。
3. 版本：发布一个高于 0.29.0 的新版本（按语义化版本定，如 0.29.1 / 0.30.0），`package.json` 与 Cargo workspace 版本保持一致。
4. **下线 0.29.0（关键）**：在 GitHub 把 v0.29.0 release 设为 draft / 预发布，或移除其安装包资产（`heimdall-Setup-0.29.0.exe`、`latest.yml` 等）；
   确保 `latest.yml` 与 latest 指针只指向新修好的版本，任何用户都无法再下载到 0.29.0。优先隐藏资产与降级指针，不要删除源码 tag。

## 参考错误码（`crates/heimdall-installer/src/lib.rs`）
`SUCCESS=0`，`USER_CANCELLED=3`，`FILES_IN_USE=10`，`PAYLOAD_INVALID=20`，`INSTALL_FAILED=21`，`UPDATE_FAILED=22`，`WEBVIEW2_MISSING=40`。
