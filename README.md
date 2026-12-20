<div align="center">
  <img src="public/app-icon.svg" width="112" height="112" alt="Nocta Logo" />
  <h1>Nocta · 诺塔</h1>
  <p>基于 Tauri 2.0 + Rust + libmpv 构建的跨平台 Emby / Jellyfin 桌面客户端，支持明暗双主题、原画硬解直出、高帧率弹幕渲染与端到端加密配置同步。</p>

  <p>
    <a href="https://github.com/wade6716/Nocta/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/wade6716/Nocta/ci.yml?branch=main&label=CI&style=flat-square&logo=githubactions&logoColor=white" alt="CI Status" /></a>
    <a href="https://github.com/wade6716/Nocta/releases"><img src="https://img.shields.io/github/v/release/wade6716/Nocta?style=flat-square&logo=github&color=38BDF8" alt="GitHub Release" /></a>
    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-blue?style=flat-square" alt="Platforms" />
    <a href="https://tauri.app/"><img src="https://img.shields.io/badge/Tauri-2.0-24C8DB?style=flat-square&logo=tauri&logoColor=white" alt="Tauri 2" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green.svg?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="#核心特性">核心特性</a> ·
    <a href="#下载与安装">下载安装</a> ·
    <a href="#快捷键与鼠标手势">快捷键</a> ·
    <a href="#弹幕服务接入">弹幕接入</a> ·
    <a href="#本地开发与构建">本地开发</a> ·
    <a href="CHANGELOG.md">更新日志</a>
  </p>
</div>

---

## 界面预览

<div align="center">
  <img src="docs/images/home-preview.jpg" alt="Nocta 首页界面预览" width="100%" />
  <p><sub>首页影院界面（亮色主题 · 精选轮播、继续观看与分类海报墙）</sub></p>
</div>

---

## 核心特性

### 原生硬解与原画直出
- **双层透明渲染架构**：通过 Tauri 2.0 + `libmpv` 在 Windows、macOS、Linux 上实现硬件直解，支持 MKV、HEVC (H.265)、AV1、4K HDR10 / Dolby Vision 与常见高清多声道音轨，坚持零转码原画直出；上层透明 WebView 承载高帧率弹幕与控制界面（macOS 原生全屏下自动切换为独立透明操作浮层）。
- **专业画质与音字幕调校**：提供硬解策略切换、HDR 色调映射、去色带、色彩微调、画面比例与宽银幕布局、双语字幕、拖放加载本地外挂字幕（`.srt` / `.ass` / `.vtt`）、200% 音量增益、人声动态均衡、A-B 循环与无损 PNG 截图。
- **实时遥测与无遮挡缓冲提示**：按 `I` 键查看硬解状态与媒体技术参数（支持复制脱敏诊断报告）；播放中途缓冲仅显示轻量网速指示，不遮挡画面。

### 高帧率弹幕渲染
- **纯 HTTP 客户端**：不内置、不捆绑任何弹幕服务端，支持对接兼容标准弹弹play接口协议的自建服务。
- **智能匹配与防刷屏**：按片名、季/集信息自动匹配并支持手动搜索绑定与同剧延续；提供 3 秒窗口重复弹幕合并、色彩模式、字号/描边/透明度/最大行数/显示区域/滚动速度调节与进度条高能热力曲线。
- **21:9 宽银幕贴底布局**：可将宽银幕画面下移贴底，利用顶部留白承载弹幕，减少对主体画面与字幕的遮挡。

### 智能缓冲、纯内存预加载与片头片尾跳过
- **动态时长缓冲与零落盘预加载**：支持按观影时长（默认 5 分钟，可调 1~30 分钟）与安全内存上限（256 MB ~ 2 GB）动态调整缓存；临近本集结尾时在纯内存中预加载下一集并自动跳过片头区间，切集后稳定播放即释放内存。
- **片头片尾跳过**：结合媒体章节信息与手动打点，支持片头自动跳过与片尾倒计时轻提示（支持单集/整剧配置与多端同步）。

### 多服务器、多备用线路与独立音乐空间
- **多服务器聚合与跨库搜索**：支持管理多台 Emby / Jellyfin 服务器，并发执行跨库穿透检索并在点击跨服条目时自动切换上下文；提供统一的「继续观看与最近播放」视图，过滤非视频内容并自动合并同剧多集。
- **主备多线路与原画测速**：单台服务器支持配置主线路与多条备用线路，支持独立代理策略与零落盘流媒体真实网速测试，以及跨服观影账本续播提示。
- **独立音乐空间**：与影视库严格隔离，支持音乐浏览与后台播放，接入系统媒体会话控制与耳机断连自动暂停。

### 端到端加密同步与本地备份
- **多协议双向智能合并**：支持 WebDAV、S3 兼容对象存储（AWS S3、Cloudflare R2、MinIO 等）与 SMB 局域网共享，基于字段级时间戳与删除墓碑实现多端配置智能合并。
- **PBKDF2 + AES-256-GCM 加密**：配置同步密钥后，敏感凭据与播放偏好均在本机加密后再上传，云端仅保存密文；同时支持本地 JSON 导出/导入（可选脱敏或独立密码加密）。

### 系统代理与跨平台自动更新
- **统一网络与代理策略**：支持「跟随系统代理 / 手动 HTTP·SOCKS5 / 直连」，遵循系统代理绕过规则，统一媒体库、图片、播放流、测速与同步的网络路由。
- **签名校验自动更新**：内置 Ed25519 公钥验签，支持正式版与预发布双通道、GitHub 下载镜像前缀配置及应用内下载重启安装。

---

## 下载与安装

前往 [GitHub Releases](https://github.com/wade6716/Nocta/releases) 下载对应平台与架构的安装包：

| 平台与架构 | 安装包格式 | 说明 |
| :--- | :--- | :--- |
| Windows (x64) | `Nocta_*_windows_x64-setup.exe` | NSIS 安装程序（内置 `libmpv` 运行库） |
| macOS (Apple Silicon) | `Nocta_*_macos_aarch64.dmg` | 适配 M1 / M2 / M3 / M4 系列芯片 |
| macOS (Intel) | `Nocta_*_macos_x64.dmg` | 适配 Intel 处理器 Mac |
| Linux (x64) | `Nocta_*_linux_*.deb` | Debian / Ubuntu 安装包 |

> [!TIP]
> **macOS 首次打开提示“已损坏”或“无法验证开发者”？**
> 由于开源构建未申请苹果公证，拖入「应用程序」后可在终端执行以下命令解除隔离属性：
> ```bash
> sudo xattr -rd com.apple.quarantine /Applications/Nocta.app
> ```
> 也可前往「系统设置 → 隐私与安全性」点击「仍要打开」。

---

## 快捷键与鼠标手势

| 模块 | 按键 / 手势 | 功能 |
| :--- | :--- | :--- |
| 播放控制 | `Space` / `单击` | 播放 / 暂停 |
| | `←` / `→` | 快退 / 快进 5 秒（可在控制栏调整步长） |
| | `长按 →` | 临时倍速快进，松手恢复 |
| | `↑` / `↓` / `滚轮` | 调节音量（±5%，最高 200% 增益） |
| | `Shift + 滚轮` | 精确微调进度（±5 秒） |
| | `M` / `[` `]` `\` | 静音 / 减速 / 加速 / 重置 1.0x |
| 弹幕与字幕 | `D` / `G` `H` | 开关弹幕 / 弹幕偏移 `-0.5s` `+0.5s` |
| | `C` / `A` / `Z` `X` | 轮换字幕 / 轮换音轨 / 字幕偏移 `-0.5s` `+0.5s` |
| | `拖放文件` / `,` `.` | 加载本地 `.srt` / `.ass` / `.vtt` 外挂字幕 / 暂停逐帧步进 |
| 剧集与窗口 | `L` / `P` `N` | 跳过片头 / 上一集 / 下一集 |
| | `T` / `S` / `I` | 窗口置顶 / 无损 PNG 截图 / 实时遥测 HUD |
| | `F` / `双击` / `?` / `Esc` | 全屏切换 / 快捷键面板 / 分层关闭浮层或返回 |

---

## 弹幕服务接入

Nocta 仅作为纯 HTTP 客户端，可对接兼容标准弹弹play接口协议的弹幕聚合服务：

1. 打开「设置 → 弹幕节点」或播放器右侧弹幕抽屉；
2. 点击 **添加节点** 并填写节点地址（如服务端启用了 Token，直接将其附在 URL 路径末尾）：
   ```text
   https://danmu.example.com/<token>
   ```
3. 点击测速即可验证节点连通性与响应延迟。

---

## 技术栈

| 领域 | 技术选型 |
| :--- | :--- |
| 桌面壳层与后端 | [Tauri 2.0](https://tauri.app/) · [Rust (2021)](https://www.rust-lang.org/) |
| 前端框架 | [React 19](https://react.dev/) · [TypeScript 5](https://www.typescriptlang.org/) · React Router 7 |
| 构建与包管理 | [Vite 6](https://vitejs.dev/) · [pnpm](https://pnpm.io/) |
| 样式与图标 | [Tailwind CSS 3](https://tailwindcss.com/) · [Lucide Icons](https://lucide.dev/) |
| 状态管理 | [Zustand 5](https://zustand-demo.pmnd.rs/) |
| 播放内核 | [`libmpv`](https://mpv.io/) (`tauri-plugin-libmpv`) · HTML5 Video |
| 弹幕渲染 | [`wade6716/Danmaku`](https://github.com/wade6716/Danmaku) (Canvas) |

---

## 本地开发与构建

### 前置环境
- [Node.js](https://nodejs.org/) `>= 22` 与 [pnpm](https://pnpm.io/)
- [Rust](https://www.rust-lang.org/tools/install) (Stable) 及对应平台编译工具链（Windows 需 Visual Studio Build Tools；macOS 需 Xcode Command Line Tools；Linux 需 WebKitGTK 与 `libmpv` 开发包）

### 快速启动

```bash
# 1. 克隆仓库并安装前端依赖
git clone https://github.com/wade6716/Nocta.git
cd Nocta
pnpm install

# 2. 同步 libmpv 动态库（macOS 需预先执行 brew install mpv）
pnpm setup-mpv

# 3. 启动桌面端开发模式
pnpm tauri dev
```

### 常用校验与打包命令

```bash
# 前端类型检查与生产构建
pnpm build

# 前端自动化单元测试
pnpm test

# Rust 后端单元测试
cargo test --manifest-path src-tauri/Cargo.toml

# 构建桌面端发行安装包（输出至 src-tauri/target/release/bundle/）
pnpm tauri build
```

---

## 贡献指南

欢迎通过 Issue 与 Pull Request 参与改进 Nocta：

1. Fork 本仓库并创建特性分支（如 `feat/your-feature` 或 `fix/your-fix`）；
2. 完成修改后，确保 `pnpm build`、`pnpm test`（及涉及 Rust 后端改动时的 `cargo test --manifest-path src-tauri/Cargo.toml`）全部通过；
3. 提交 Pull Request，简要说明改动背景与验证方式（提交信息建议遵循 [Conventional Commits](https://www.conventionalcommits.org/)）。

请勿在提交内容、日志或文档中包含个人隐私信息、真实服务器地址或账号凭据。版本变更记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 免责声明

本项目仅作为通用 **Emby / Jellyfin** 媒体库桌面客户端与播放器工具，供技术学习与日常使用。本项目不内置、不提供、不聚合、不分发任何影视媒体内容、服务器地址、账号凭据或第三方弹幕数据源。所有内容均来自用户自行连接或合法授权的服务端，请遵守所在国家或地区的相关法律法规。

## 开源许可

本项目基于 [MIT License](LICENSE) 开源。
