# Nocta (诺塔) · Agent Rules & Architecture Guardrails

**Nocta · 诺塔** 是基于 Tauri 2.0 构建的沉浸式私人影院客户端（支持明暗双主题），深度集成 Emby / Jellyfin 媒体库与独立音乐空间，支持多备用线路、原画流媒体测速、全网弹幕自动匹配与 Canvas 渲染，以及多端加密配置同步。

- 详细功能背景与迭代记录：[`MEMORY.md`](MEMORY.md)
- 视觉与交互设计规范：[`UI_UX_DESIGN_SPEC.md`](UI_UX_DESIGN_SPEC.md)
- 版本更新亮点：[`CHANGELOG.md`](CHANGELOG.md)

---

## 一、不可违背的硬性约束 (Hard Rules)

### 1. 开源隐私与 Git 提交身份
- 当前为**开源项目**，**严禁在提交的代码、注释、测试、文档、日志或 Commit / PR 内容中涉及任何个人隐私与个人信息**（含真实姓名、外部邮箱、账号密码、私钥/Token、个人服务器地址与本机绝对路径）。
- Git 提交身份必须使用用户名 `Wade` 与 GitHub 隐私邮箱 `59910348+wade6716@users.noreply.github.com`。

### 2. 产品边界与内容纯净
- **弹幕客户端纯粹性**：绝不捆绑/打包任何服务端程序（含 `danmu_api`），仅作纯 HTTP 消费者；Token 必须直接包含在 API 地址中，UI 不得增加独立 Token 输入框。
- **弹幕测速路由**：节点探测必须使用 `${base}/api/config`（回退 `POST /api/v2/match` 或 `GET /`）；**严禁使用 `/api/v2/version`**（`danmu_api` 中不存在，会 404 误报离线）。
- **媒体库视频纯净与剧集合并**：“继续观看”与“最近播放”严禁展示音频/歌单等非视频内容；同剧多集必须经 `mergeMediaBySeries` 合并，仅保留最新单集与进度。
- **品牌与图标**：主品牌统一为 `Nocta · 诺塔`（已由「夜幕」更名）；图标母版 [`app-icon.svg`](app-icon.svg) 更新后须运行 `pnpm tauri icon app-icon.svg` 同步生成 `src-tauri/icons/`。

### 3. 构建与测试验证
- **纯文档修改**：核对内容、链接有效性与 `git diff` 即可，免跑 `pnpm build`。
- **前端代码变更**：提交前必须运行 `pnpm build`（`tsc && vite build`）、`pnpm exec tsc --noEmit -p tsconfig.test.json`、`node scripts/verify-version-sync.mjs` 与 `pnpm test`（统一经 `node:test + tsx` 运行 L0 架构红线守卫、L1 核心契约单测与 L2 `happy-dom` Hook/组件测试）；涉及核心路由、登录、播放器 UI、双空间或配置导入导出交互变更时，同步运行 `pnpm run test:e2e`（Playwright Mock Emby + Danmu E2E 冒烟套件）确保零错误。
- **Rust 后端变更**：本地/环境可用时运行 `cargo check --manifest-path src-tauri/Cargo.toml` 及 `cargo test --manifest-path src-tauri/Cargo.toml`（含 `stream` 本地环回套接字集成测试）。

### 4. 按风险分级交付工作流与 Git 纪律
- **通用纪律**：
  - 开发/提交前先同步 `origin/main`（工作区有他人未提交改动时用 `git fetch && git merge origin/main`，**禁止 `git rebase --autostash`**）。
  - 仅显式 `git add <files>` 提交本次任务文件（**严禁 `git add -A` / `git add .`**）。
  - **在远程环境开发时，每次任务验证完成后直接按对应级别 `git commit` 并 `git push`（含 PR 创建/合并），无需再次询问**。
- **🟢 轻量改动（直推 `main`，免 PR / 免子代理）**：纯文档、文案/样式微调或约 ≤ 50 行低风险单点小修（不涉及核心状态/持久化/并发），完成对应验证并自检 `git diff` 后直接提交推送。
- **🟡 常规改动（PR + 主代理自查，子代理按需）**：普通 UI 功能、单页交互优化、非核心 Bug 修复，切特性分支提 PR（`gh pr create`），构建与测试通过并自查 diff 后 Squash 合并删分支；用户要求或存在疑点时再启用子代理审查。
- **🔴 核心/高危改动（PR + 独立子代理 Review）**：涉及配置同步合并、认证凭据、`libmpv` FFI/缓冲/预加载/MKV 切片、macOS 原生窗口/全屏嵌入、Rust 代理/中转/测速、CI 发版流水线或跨模块大重构时，须通过特性分支提 PR 并启用只读 Code Reviewer 子代理**重点审查 `git diff` 与关键调用点**；检出 Blocker / Major 修复并针对性复核通过后 Squash 合并删分支。
- **Code Review 务实原则**：审查与评估 Code Review 意见须结合项目实际情况与投入产出比，**禁止吹毛求疵、小题大做或机械照搬**；对脱离实际场景、过度设计或与现有权衡相悖的不合理修复建议，可直接说明理由予以否决。
- **小版本发布**：按需集中发版，在 `main` 上同步更新 [`package.json`](package.json)、[`src-tauri/Cargo.toml`](src-tauri/Cargo.toml)、[`src-tauri/Cargo.lock`](src-tauri/Cargo.lock) 与 [`CHANGELOG.md`](CHANGELOG.md)，运行 `pnpm build` 零错误后提交 `release: v<version>` 并推送 `main` 触发自动发版流水线。

### 5. 文档治理原则
- 本文件聚焦硬性约束与跨任务高危架构红线（不设固定文件大小上限）；更新时尽量原地合并/覆写对应章节并清理过时条款，保持与最新代码完全一致；普通功能说明与迭代流水归档至 [`MEMORY.md`](MEMORY.md) 或 [`UI_UX_DESIGN_SPEC.md`](UI_UX_DESIGN_SPEC.md)。

---

## 二、核心架构红线与排坑指南

### 1. Emby 媒体库、搜索、多备用线路、原画直链与测速
- **跨库穿透与多服聚合搜索 ([`src/api/emby/`](src/api/emby/), barrel [`embyClient.ts`](src/api/embyClient.ts) / [`SearchPage.tsx`](src/pages/SearchPage.tsx))**：
  - 许多库被管理员「从全局搜索中排除」，搜索须经 `getCachedSearchViews`（5 分钟 TTL，取 `getUserViews().Items` 并排除 `music`/`photos`）并发带 `ParentId` 穿透检索并注入 `LibraryName`/`LibraryId`。
  - `IncludeItemTypes` 须含 `Movie,Series,Episode,Video,BoxSet`，经 `mergeMediaBySeries(items, { preferSeries: true })` 保留剧集主体；多服联合检索调用 `searchFederatedMediaItems` 流式回调 + 独立 `timeoutMs`，并用 `searchReqIdRef` 防过期竞态。
- **跨服卡片、切服与切线同步**：
  - 多服条目注入 `ServerId`/`ServerName`/`ServerUrl`，海报寻址优先 `item.ServerUrl || serverUrl`。
  - 全站任意路由可切服/切线，执行前必须调用 `setCurrentServer` / `switchServerLine` 并清理媒体库缓存与 SWR 页面缓存（[`pageCache.ts`](src/services/pageCache.ts)，递增 `cacheVersion`）；[`HomePage.tsx`](src/pages/HomePage.tsx) 用 `loadReqIdRef` 丢弃旧服慢响应。
- **多备用线路与统一代理策略 ([`serverLines.ts`](src/utils/serverLines.ts) / [`useAuthStore.ts`](src/stores/useAuthStore.ts))**：
  - 单台服务器支持主线路 + 多条 `backupLines`（共享账号与令牌），每条线路可独立设为 `follow` / `direct` / `proxy` 并叠加单服 `directLibrary` / `directPlayback`。
  - 所有读写/切线/导入必须经 `reconcileServerLines` 保持 `url`、`primaryUrl` 与 `activeLineId` 一致；媒体库/图片/播放/预加载/中转/诊断/测速统一经 `resolveLineProxyPolicy` 与 `resolveServerPlaybackProxyOptions` 解析代理策略，严禁各模块自行拼装。
- **剧集总集数、`Episode` 归属与首页卡片元数据**：
  - `Series` 总集数取 `RecursiveItemCount`，API `Fields` 须显式包含 `ChildCount,RecursiveItemCount,Status`；首页与续播接口（`PLAYBACK_MEDIA_FIELDS`、`getLatestItems`）须含 `ProductionYear,PremiereDate,Genres,OfficialRating,RunTimeTicks,Taglines` 防缺年份流派。
  - [`DetailPage.tsx`](src/pages/DetailPage.tsx) 遇 `Episode && SeriesId` 须并发拉父级 `Series` 详情；分集 `Backdrop` 优先取 `ParentBackdropItemId || SeriesId` 配 `ParentBackdropImageTags?.[0]`。
- **无 `tag` 图片 500 防护**：
  - 部分 `.strm`/未刮削条目无 `&tag=` 或强转 `&format=webp` 会触发服务端 `.NET NullReferenceException (500)`。**严禁盲发无 `tag` 图片请求或在 `onError` 中剥离 `&tag=` 重试**；统一走 `resolveEpisodeThumbnailUrl` / `resolveItemPosterUrl` / `resolveItemBackdropUrl`（无 tag 直接本地占位、零网络请求），`onError` 须带步进锁仅 via `stripImageFormatWebp` 剥离 `&format=webp`（保留 `&tag=`）重试一次。
- **100% 零转码原画直出 & 多版本择优**：
  - 视频流仅允许 `static=true` 直出，**严禁请求实时转码或 MP4 重封装**；HTML5 不支持格式直接报错并引导切 MPV。
  - `buildNativeDirectStreamUrl` 优先 `DirectStreamUrl` → 标准 `/stream.{ext}?static=true` 并规范化容器后缀，**绝不能绕过服务端 302/307 重写直接优先返回 `.strm` (`IsRemote`) 陈旧 `mediaSource.Path`**（仅作末位 fallback）。所有起播统一经 [`playbackSessionService.ts`](src/player/playbackSessionService.ts) `sortMediaSourcesByQuality` 择优（禁直取 `MediaSources[0]`）。
- **流媒体真实网速测试 ([`speedtest.rs`](src-tauri/src/speedtest.rs) / [`streamSpeedTestService.ts`](src/services/streamSpeedTestService.ts) / [`useSpeedTestStore.ts`](src/stores/useSpeedTestStore.ts))**：
  - 零落盘拉取原画直链且**严禁上报观看历史**；完整遵循线路代理策略、SOCKS5H 远端 DNS 与 302 跨域鉴权剥离；采用 1 秒滑动窗口平滑突发尖峰（有效峰值门限 `>= 500ms`）；全站（含弹窗局部测速 via `registerExternalSpeedTestCanceller`）严格保持**全局单任务互斥**防抢带宽。
- **统一 UA、会话一致与禁自动切换**：
  - 前后端（`src/api/emby/userAgent.ts`、[`src-tauri/src/stream/`](src-tauri/src/stream/)、[`proxy.rs`](src-tauri/src/proxy.rs)、[`speedtest.rs`](src-tauri/src/speedtest.rs)）统一默认 UA `Nocta/${APP_VERSION} (Desktop; EmbyClient)` 与 `Client="Nocta"`；`X-Emby-Authorization` 的 `Client` 与 `Version` 须与生效 UA 对齐，仅 `isTauriEnvironment()` 为 `true` 时注入 `User-Agent`。
  - **严禁程序自动切换、轮询或试探其他 UA（即使播放失败/403）**；启用非默认模拟客户端 UA 前须经 [`CustomUaRiskModal.tsx`](src/components/common/CustomUaRiskModal.tsx) 强制阅读 5 秒确认（修改 UA 默认不自动换取新会话令牌）。

---

### 2. 播放器引擎 (`libmpv` / HTML5)、MKV 切片、缓冲与预加载
- **FFI 内存安全与实例复用红线**：
  - **严禁调用 `getProperty(..., 'node')`**（`nini22P/libmpv-wrapper` 栈指针 8 字节而 C API 写 16 字节 `mpv_node` 必现栈溢出崩溃），复杂/数值属性一律通过 `observeProperties` 获取。
  - **严禁调用 `tauri-plugin-libmpv` 的 `destroy()`**（存在 UAF 竞态）。`'main'` 实例进程级复用，离页仅解绑监听并 `setProperty('pause', true)` + `command('stop')`。
- **MPV 参数与起播生命周期 ([`MpvPlayerEngine.ts`](src/player/MpvPlayerEngine.ts))**：
  - `X-Emby-Authorization` 含逗号，**严禁 `setProperty('http-header-fields', ...)`**，须用 `change-list clr/append`；`demuxer-max-bytes` 须传 `String(bytes)`；因 `nini22P/libmpv-wrapper` 会把所有 JSON 数字优先按 `as_f64()` 转为 `MPV_FORMAT_DOUBLE`，**`sid`/`secondary-sid`/`aid`/`osd-level` 等 Choices 整型属性严禁传 JS `number`**（必返 `-11: error accessing property`），必须传字符串（如 `'1'`、`'0'`、`'no'`、`'auto'`）。
  - 必须配置 15 秒网络超时（`network-timeout=15` 与 `rw_timeout=15000000`）；`reconnect_streamed=1` 仅用于直播流，点播流严禁附加。
  - **严禁 `file-loaded` 重复下发 `seek` 与强设 `force-seekable: 'yes'`**：起播仅靠 `loadfile` 前预设 `start`；置 `force-seekable: 'no'`、`hr-seek: 'no'`、`demuxer-mkv-probe-start-time: 'no'`、`demuxer-mkv-subtitle-preroll: 'no'`，防 302/MKV 续播废除 Range 从 byte 0 狂拖。仅在 `playback-restart` 且 `!partiallySeekable && seekable !== false && Δ>3s` 时补救 `absolute+keyframes`。
- **首帧、测速与 MKV `Cues` 切片看门狗 ([`playbackStateGuard.ts`](src/player/playbackStateGuard.ts) / [`src-tauri/src/stream/`](src-tauri/src/stream/) / [`useStreamDiagnosticsAndRelay.ts`](src/player/hooks/useStreamDiagnosticsAndRelay.ts))**：
  - 仅当 `voConfigured || playbackRestart` 才退出 `isLoadingVideo`（`hasFirstFrame`）；`shouldDanmakuRun` 在加载/缓冲/`!hasFirstFrame` 时暂停弹幕，[`MpvDanmakuBridge.ts`](src/components/player/MpvDanmakuBridge.ts) 外推限 `1.5s`。
  - `cache-speed` 为 `0` 时用安全 `'int64'` 轮询 `stream-pos` 补齐网速（读取失败不得伪造 `0 KB/s`，直连寻址期展示「定位中」）；Loading 遮罩用 `z-[15]` 配合 [`PlayerOsd.tsx`](src/components/player/PlayerOsd.tsx) `disableCenterClick` 防 `z-20` 透明交互层吞掉居中按钮点击。
  - `diagnose_stream_url` 按 `SeekPosition` 校验 `Cues` 完整度与覆盖时长；无/残缺 `Cues` 且支持中段 Range 的 MKV 深度续播（`> 3min`）或播放中跳转走按需插值二分 Cluster 切片（`parse_mkv_slice_head` 必须中和旧 `SeekHead`/`Cues` 偏移），`< 30s` 退出切片重载；已开流寻址期禁止 8s 看门狗误掐断，中段不支持 Range（200）时引导从 `00:00` 播放并保留一键复制诊断日志。
- **进度保护、跳过片头片尾与字幕避让 ([`skipSegmentsUtils.ts`](src/player/skipSegmentsUtils.ts) / [`subtitleStyleUtils.ts`](src/player/subtitleStyleUtils.ts))**：
  - 用 `hasInitialSeekedRef` 拦截首跳前 0 秒 `onTimeUpdate`；停播/切集读现场秒数或 `lastValidTimeRef.current` 并以 `reportedStoppedSessionRef` 防覆盖；距片尾 `< 15s` 或 `> 98%` 视作完播；自动跳过片尾提前 5 秒弹出倒计时（无下一集时 `seek(total - 1)`）；`loadEpoch` 与 `isSwitchingEpisodeRef` 隔离切集旧流。
  - 字幕自定义样式与底栏动态避让通过 `subtitleStyleUtils` 统一钳制与计算。
- **动态时长缓冲、纯内存预加载与缓冲态解耦 ([`useNextEpisodePreloader.ts`](src/player/hooks/useNextEpisodePreloader.ts))**：
  - `setBufferConfig` 协同下发 `demuxer-readahead-secs` 与受 `cacheMemoryCapMB` 约束的 `demuxer-max-bytes` 防 OOM；起播未出首帧或缓冲 `> 2.5s` 时暂停/取消下一集预载让出带宽。
  - 预加载用 1 MiB 内存分块，**严禁持 `RwLock` 跨越 `.await`**；文件大小用 `GET Range: bytes=0-0` 探测；302 跨域剥离鉴权头；稳定起播后调 `release_active_preload_memory`；`-13` 调 `diagnose_stream_url` 必要时降级 `start_stream_relay`。
  - 播放中缓冲仅显示 `pointer-events-none` 的 [`BufferingIndicator.tsx`](src/components/player/BufferingIndicator.tsx)，**严禁拉起全屏 `isLoadingVideo` 或强制显示 OSD**。

---

### 3. 视窗穿透、双主题性能、Keep-Alive 与 macOS 原生集成
- **透明穿透与原生毛玻璃隔离 ([`index.css`](src/index.css) / [`lib.rs`](src-tauri/src/lib.rs) / [`useThemeStore.ts`](src/stores/useThemeStore.ts))**：
  - `html, body, #root` 必须保持 `background-color: transparent;`；进入 `/player/*` 时 [`App.tsx`](src/App.tsx) `<main>` 透明且**必须立即调用 `set_window_glass_effect("off")` 清除原生效果**（macOS 为 `UnderWindowBackground`、Windows 为硬件级 `Mica`），严禁遮挡底层 `libmpv`。
  - Windows 端默认关闭原生毛玻璃（macOS 默认开启），且 `set_window_glass_effect` 内置按窗口缓存去重，严禁退回高延迟 `Acrylic`。
- **透明 WebView 叠层与 Tailwind v3 红线**：
  - Windows 透明 WebView2 上悬浮于视频画面的浮层**严禁大半径外阴影**（产生 1px 黑色轮廓伪影），且 `backdrop-blur-*` 无法模糊原生底层视频，须用高不透明深色底（如 `bg-[#0B0E17]/95`）+ `border-white/15`。
  - Tailwind v3 透明度修饰符**必须为 5 的倍数或方括号任意值**（如 `/95`、`/[0.92]`、`z-[35]`），裸非 5 倍数会被静默丢弃。
- **双主题视觉、零重渲染滚动与冷启动约束**：
  - 亮色主画布采用纯净不透明 `#FFFFFF`（`#F5F5F7` 用于侧边栏/分组，`<main>` 须实色 `bg-canvas` 防背后窗口透字，禁叠青/紫径向光斑与亮色 Hero 底部白雾）、暗色 `#0A0A0C`，亮色互动主色收敛为 `#1D1D1F`；新增非播放页裸深色背景须同步检查 [`index.css`](src/index.css) 亮色桥接与 [`light-theme-bridge.test.mjs`](scripts/light-theme-bridge.test.mjs)。
  - 首页与详情页滚动进度已剥离至独立 `rAF` 节流 Store [`useShellScrollStore.ts`](src/stores/useShellScrollStore.ts)（量化 `heroScrollProgress`，仅顶栏订阅），**严禁把滚动进度放回 `App` 根组件 state** 引发整树重渲染；`DetailPage` Hero 背景须在容器内用 `absolute inset-0`（**禁 `fixed -z-10`**）；无服务器冷启动须保留直达 `/settings?tab=sync` 的配置恢复入口。
- **macOS 原生交通灯、嵌入、圆角裁剪、Dock 图标与焦点恢复**：
  - 禁 CSS 模拟交通灯，由 [`tauri.macos.conf.json`](src-tauri/tauri.macos.conf.json) 配置 Overlay 交通灯；[`mpv_embed_macos.m`](src-tauri/src/mpv_embed_macos.m) 在主线程以 `addChildWindow` 嵌入 mpv 窗口（选项为 `input-cursor-passthrough`，AppKit 须经 `run_on_main_thread`）。
  - 嵌入的 `g_mpv_window` 在窗口态必须保持 `opaque = NO` 与 `clearColor` 背景，并通过连续圆角 `CALayer`（`kCACornerCurveContinuous` + `masksToBounds`）同步主窗口圆角半径，**窗口态严禁设为实色不透明黑底**导致四角露黑直角；仅在全屏态（`radius == 0`，无圆角裁剪）切为 `opaque = YES` + `blackColor` 以启用 WindowServer 遮挡剔除（退全屏缩放前必须立即恢复 `opaque = NO` + `clearColor`）；[`build.rs`](src-tauri/build.rs) 须链接 `QuartzCore` 与 `CoreGraphics`。
  - 启动时须经 `mpv_embed::protect_app_icon` 防止 `libmpv` 覆盖 macOS Dock 图标；主窗口激活与退全屏后经 `nocta_configure_main_window` 自动恢复 `WKWebView` `firstResponder` 焦点，`KeyF` 防 `e.repeat` 连发。
- **macOS 传统无边框全屏（Legacy Fullscreen，单 WebView 架构）([`mpv_embed_macos.m`](src-tauri/src/mpv_embed_macos.m) / [`mpv_embed.rs`](src-tauri/src/mpv_embed.rs) / [`lib.rs`](src-tauri/src/lib.rs))**：
  - macOS 全屏统一采用**同桌面无边框全屏**（不调用系统原生 Space `toggleFullScreen:`，已彻底移除 `osd-overlay` 双窗口子系统），保持主 `WKWebView` 窗口始终压于 `g_mpv_window`（`vo=gpu-next`）之上，窗口态与全屏态共用单一 [`PlayerPage.tsx`](src/pages/PlayerPage.tsx) 与弹幕 Canvas。
  - 进入全屏时临时切换 `NSWindowStyleMaskBorderless` 消除系统圆角与交通灯、按运行时 `NSScreen.safeAreaInsets.top`（**严禁使用 `@available`** 防 `thin-LTO` 链接缺失符号）避让刘海屏安全区，并启用 `AutoHideMenuBar | AutoHideDock`；`NSApp` 失焦切应用时必须自动恢复 `NSApplicationPresentationDefault` 让出菜单栏/Dock，退全屏还原 `styleMask`、窗口几何与 `{ x: 16, y: 18 }` 交通灯偏移并恢复 `WKWebView` `firstResponder`。
  - 主窗口必须拦截 `toggleFullScreen:` 将左上角原生绿色全屏按钮与 `Ctrl+Cmd+F` 统一路由至传统无边框全屏，并通过 `nocta://fullscreen-changed` 事件与 `windowCommands.setWindowFullscreen` / `isWindowFullscreen` 同步前端全屏状态。

---

### 4. 弹幕系统与零闪烁渲染
- **CI 源码直编 ([`vite.config.ts`](vite.config.ts))**：`danmaku` 须优先解析 `src/index.js` 并保留在 `optimizeDeps.exclude`，严禁 CI 退回旧 `dist/`。
- **零闪烁与按需懒加载 ([`useDanmakuSession.ts`](src/player/hooks/useDanmakuSession.ts))**：
  - `formattedComments` 的 `useMemo` **严禁依赖 `visible`/`opacity`/`speed`/`area`/`maxLines`/`bottomMargin`/`showHeatmap`**，防拖滑块 Canvas 重建闪烁。
  - 弹幕拉取仅在 `visible === true` 时触发，用 `effectiveDurationRef` 读时长（**严禁将 `effectiveDuration` 加入 `triggerDanmakuLoad` 依赖**），并用 `danmakuReqIdRef` + `activeItemIdRef` 防竞态。
- **两阶段匹配、熔断与分集解析 ([`danmuClient.ts`](src/api/danmuClient.ts) / [`DanmakuDrawer.tsx`](src/components/player/DanmakuDrawer.tsx))**：
  - Stage 1 (`POST /api/v2/match`) 0 弹幕或时长偏差超阈值回退 Stage 2 关键词搜索（绝不拼 `@preferredPlatform`），仅严格更优才替换；仅网络/超时/`401`/`403`/`429`/`5xx` 触发指数熔断，`200` 空/`404` 不惩罚。
  - 分集解析经 `parseDanmuEpisodeInfo` 剥离平台前缀（不剥 `SP`/`OVA` 等），选集定位用容器 `scrollTo`（禁 `scrollIntoView`），绑定拉取用独立 `bindingEpisodeId` 防卸载列表。

---

### 5. 全栈网络代理、域名收集与配置同步
- **HTTP 作用域与 TLS ([`main.json`](src-tauri/capabilities/main.json) / [`http.ts`](src/api/http.ts))**：
  - `http:allow-fetch` 须包含显式端口通配（`http://*:*`、`http://*:*/*`、`http://*:*/**` 及对应 `https`），避开 WHATWG URLPattern 默认端口限制；`httpClient` 默认容忍自签证书并将 `socks5://` 升为 `socks5h://`。
- **OS 跳过代理与分层路由**：
  - 前后端对齐 `shouldBypassProxy` / `should_bypass_proxy` 严格遵循系统跳过代理列表（含 CIDR/`<local>`/通配），**严禁硬编码旁路私网/局域网地址**。
  - MPV 遇 `socks5` 经 Rust `ensure_socks5_http_bridge` 建 HTTP 桥，Rust 预加载/中转/测速走原生 `rustProxy`，本机环回流强制直连；WebDAV / S3 / Updater 显式传 `getGlobalProxyConfig()` 与单服 Emby 代理隔离。
- **`nocta-img` 图片代理 & 域名收集**：
  - Emby 图片经 `wrapEmbyImageUrl` 走 [`image_proxy.rs`](src-tauri/src/image_proxy.rs) 遵循应用代理与 UA，变更配置递增 `imageProxyRevision` 触发重载。
  - [`useEmbyHostsStore.ts`](src/stores/useEmbyHostsStore.ts) **严禁导入 `useAuthStore`** 防循环依赖；采集事件须保持节流去重与样本脱敏。
- **配置同步 LWW、防复活与本地导出 ([`configMerge.ts`](src/services/configMerge.ts) / [`configSyncMeta.ts`](src/services/configSyncMeta.ts) / [`useSyncStore.ts`](src/stores/useSyncStore.ts))**：
  - 双向同步与手动合并导入统一经 `mergeConfigDataWithReport` 按语义分组/分节 LWW 时间戳、规范 ID 收敛与 90 天删除墓碑单次 `'replace'` 落盘（在 `runWithSyncApplySuppression` 内执行），**严禁二次合并、用测速/`lastActive`/脱敏空值覆盖凭据或虚高时间戳**。
  - `configSyncMeta.ts` 必须保持零 Store 依赖（单 WebView 架构下已无活跃 `?osd=1` 浮层窗口，保留的 `isOsdOverlayWindow()` 防御性只读守卫仅作零成本空操作）；变更防抖自动同步（`autoSyncOnChange`）仅响应用户主动配置变更，严禁被被动测速/域名采集或同步落盘重入触发。
  - WebDAV / S3 走 `httpClient`（Tauri 下 WebDAV 置空 `Origin: ''`，400 自动升 HTTPS，404/409 自动 `MKCOL`）；Windows SMB 走 Win32 `WNetAddConnection2W`（[`sync.rs`](src-tauri/src/sync.rs)）；Windows 打开下载目录直接 `explorer <dir>`（[`system.rs`](src-tauri/src/system.rs)，**严禁 `/select,"<Path>"`** 防回退文档目录）。

---

### 6. 双空间隔离（影视 / 音乐）、Keep-Alive 与系统媒体会话
- **影视/音乐强隔离 ([`embyMusicClient.ts`](src/api/embyMusicClient.ts) / [`MusicAudioController.tsx`](src/music/MusicAudioController.tsx))**：
  - 音乐接口须限定 `CollectionType === 'music'` 视图 `ParentId` + `MediaTypes=Audio` + 客户端严格白名单；进 `/player/*` 自动暂停音乐，非视频路由由音乐控制器接管媒体会话。
- **Keep-Alive 门控 ([`App.tsx`](src/App.tsx))**：
  - 4 个隐藏态保活主标签页（`/`、`/continue-watching`、`/search`、`/music`）须以 `isActive` 门控快捷键与自动 `focus()`；离 `/player/*` 递增 `playbackDirtyRevision` 静默增量刷新。
- **媒体会话与耳机断连 ([`media_session.rs`](src-tauri/src/media_session.rs))**：
  - `lib.rs` 中 `.manage(MediaSessionState::default())` 须在 `.setup()` 前调用；Linux `souvlaki` 用 `use_zbus`（免 `libdbus-1-dev`）；Windows 在 [`Cargo.toml`](src-tauri/Cargo.toml) 同时声明 `windows-core`；外放切耳机不误停，耳机断开/切回扬声器自动暂停。

---

### 7. `libmpv` 动态库打包与本地开发前置
- **本地缺库检查**：新克隆或 `src-tauri/lib/` 仅剩 `.gitkeep` 时先运行 `pnpm setup-mpv`（[`setup-mpv.mjs`](scripts/setup-mpv.mjs) 在 macOS 找不到 Homebrew `libmpv` 时必须失败）并重启 `pnpm tauri dev`。
- **Windows DLL 126 防护**：Rust 入口调用 `SetDllDirectoryW` 并前置写入 `PATH` 注入 `lib/`，保障二级依赖 `libmpv-2.dll` 加载。
- **macOS 自包含与防双份加载**：`ensure_unix_symlink` 遇旧指向须删除重建，禁同进程加载两份 `libmpv`；通过 `[patch.crates-io]` 本地 `tauri-plugin-libmpv` 扩展 `Contents/Resources/lib` 寻址 + `RTLD_GLOBAL` 预加载；复制 Homebrew 只读 dylib 后须 `chmod 0755`。

---

### 8. CI/CD 发版、缓存与自动更新 ([`release.yml`](.github/workflows/release.yml) / [`ci.yml`](.github/workflows/ci.yml) / [`useUpdaterStore.ts`](src/stores/useUpdaterStore.ts))
- **单一版本源与 `main` 发版**：
  - [`tauri.conf.json`](src-tauri/tauri.conf.json) 用 `"version": "../package.json"`，前端注入 `__APP_VERSION__`；发版同步更新 `package.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 与 [`CHANGELOG.md`](CHANGELOG.md)，并由 [`scripts/verify-version-sync.mjs`](scripts/verify-version-sync.mjs) 在 `ci.yml` 与 `release.yml` 强制校验版本与 Tag 一致性。
  - `release.yml` 仅监听 `push: branches: [main]` 与 `workflow_dispatch`（禁设 `push.tags`），由 `build-frontend` 检查远端 `v<version>` Tag 决定 `should_release` 并先执行 `pnpm build` 与 `pnpm test`；`ci.yml` 监听 `push: [main]`、`pull_request` 与手动触发（含 `verify-version-sync`、`tsc --noEmit -p tsconfig.test.json`、`pnpm test` 及 `macos-latest` 上的 `x86_64-apple-darwin` `cargo check`）。
  - 仅 `github.ref == 'refs/heads/main'` 写缓存（`save-if`），禁 `sccache` + `rust-cache` 叠加超 10 GB 配额；保留 `[profile.release]`（`opt-level = 3`、`codegen-units = 1`、`lto = "thin"`、`strip = "symbols"`）与 `ubuntu22-tauri2-v2` APT 缓存。
- **多端编译避坑**：
  - `build-frontend` 单次编前端并以 `draft: true` 预创建 `release_id`（防 4 端并发 422、避免未完成前暴露 `/releases/latest` 404 及残留不可变 Tag）；矩阵用 [`tauri.ci.conf.json`](src-tauri/tauri.ci.conf.json) 与预编译 `cargo-tauri`。
  - Windows NSIS 在 `ubuntu-24.04` 用 `cargo-xwin`（**切勿调用 `llvm-rc --version`**）；macOS Intel 在 `macos-15` 交叉编译并优先通过 `restore-keys` 复用 `mpv-bundle-v2-macos-x86_64-*` 热缓存，仅缓存全部失效时在 `macos-15` 拉起 `prepare-macos-x64-mpv` 从最近已发布 `*_macos_x64.app.tar.gz` 提取自包含 x86_64 动态库并刷新 SHA-256 校验后的 `libmpv-wrapper.dylib`（**严禁在 `macos-15-intel` 上跑 `brew install mpv`**，Homebrew 已停止 Intel bottle 导致 2h+ 源码编译失败；**切勿 `rm -f src-tauri/lib/libmpv*.dylib`** 误删 wrapper），macOS 打包后在 `.app` 内写入相对软链 `Contents/MacOS/libmpv.dylib -> ../Resources/lib/libmpv.2.dylib` 保障只读 DMG 零 `$HOME/lib` 污染运行；改打包脚本须同步递增 `mpv_cache_version` 与 `MACOS_X64_MPV_PREFIX`；`finalize-release` 须显式写 `if: always() && ...` 防上游 `skipped` 误跳过。
- **自动更新与双通道清单**：
  - `tauri.ci.conf.json` 默认 `"createUpdaterArtifacts": false`，校验 `TAURI_SIGNING_PRIVATE_KEY` 非空后动态开启；矩阵 `includeUpdaterJson: false`，macOS 须 `--bundles app,dmg`。
  - `finalize-release` 清理旧资产豁免 `latest.json`/`*.sig`/`*.tar.gz`，调用 [`generate-updater-manifest.mjs`](scripts/generate-updater-manifest.mjs) 与 [`generate-release-notes.mjs`](scripts/generate-release-notes.mjs)；启用签名密钥时强制校验 6 个平台键（`windows-x86_64`、`windows-x86_64-nsis`、`darwin-aarch64`、`darwin-x86_64`、`linux-x86_64`、`linux-x86_64-deb`）齐全后才上传 `latest.json` 并转为 `--draft=false`，再经 SemVer 防降级校验推送至 `updater-manifests` 分支；`Cargo.toml` 保留 `updater-reqwest-socks` 统一 `reqwest 0.13` SOCKS 特性；发版前优先在 [`CHANGELOG.md`](CHANGELOG.md) 补中文更新亮点。

### 9. 模块化架构、日志治理与状态/IPC/存储护栏
- **Tauri IPC 统一出口**：全站 Rust `#[tauri::command]` 调用统一经 [`src/bridge/tauriCommands.ts`](src/bridge/tauriCommands.ts)（按领域分组并内置 `isTauriEnv()` 守卫），严禁业务文件散落裸 `invoke(...)`。
- **统一同步存储与字典裁剪**：全站 `src/stores/*.ts` 统一经 [`src/utils/storageAdapter.ts`](src/utils/storageAdapter.ts) 读写（单 WebView 架构下已无活跃 `?osd=1` 浮层窗口，适配器内保留的 `isOsdOverlayWindow()` 防御性只读守卫仅作零成本空操作），[`usePlayerStore.ts`](src/stores/usePlayerStore.ts) 字典通过 `pruneRecordByTimestamp` / `pruneRecordMaxEntries` 做无墓碑容量裁剪（严禁对容量淘汰项调用 `touchConfigMapEntry`）。
- **高频时间与播放器状态机隔离**：250ms 播放进度隔离在 [`usePlaybackTimeStore.ts`](src/stores/usePlaybackTimeStore.ts)（[`PlayerPage.tsx`](src/pages/PlayerPage.tsx) 根组件禁订 `currentTime`）；播放生命周期经 [`playbackMachine.ts`](src/player/playbackMachine.ts) 及领域 Hooks（`useStreamDiagnosticsAndRelay`、`useEpisodeNavigation`、`usePlayerKeyboardAndGestures`）与宿主组件（`PlayerLoadingOverlay`、`PlayerPanelsHost`）编排。
- **诊断日志架构与本地隔离 (`v0.3.33`) ([`logger.rs`](src-tauri/src/logger.rs) / [`loggerService.ts`](src/services/loggerService.ts) / [`loggerUtils.ts`](src/utils/loggerUtils.ts) / [`useLoggingStore.ts`](src/stores/useLoggingStore.ts))**：
  - 日志开关与级别为**纯本机排障配置**（默认关闭，关闭态热路径仅单布尔值判定、零序列化与零 IPC 开销），**严禁纳入跨端云同步或配置导出/合并**（单 WebView 架构下已无活跃 `?osd=1` 浮层窗口，`isOsdOverlayWindow()` 防御性只读守卫保留在 `installGlobalLogCapture()` 入口作零成本空操作）。
  - 前后端日志管线必须执行统一隐私脱敏（URL 凭据/查询参数、`Authorization`/`X-Emby-Authorization`、`Cookie`、敏感 JSON 键值），落盘文件受按日轮转、单文件体积上限与 7 天/14 文件自动清理约束，日志上报异常必须静默以防递归风暴。
- **设置页与 Emby API 分层**：设置页已拆分为 [`src/pages/settings/`](src/pages/settings/)（`SettingsPage.tsx` 为轻量导航壳）；Emby 客户端已拆分为 [`src/api/emby/`](src/api/emby/)（`embyClient.ts` 为纯 barrel re-export）。
