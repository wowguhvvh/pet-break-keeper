# Pet Gatekeeper · 桌面写实萌宠休息提醒助手

> 一款极简、轻量化的 **Windows & macOS** 桌面休息提醒软件。持续使用电脑达到设定时长后，高清写实小猫或小狗会走出屏幕陪你放松几分钟。

---

## 下载即用（Windows & macOS）

无需安装 Node.js 或任何运行环境，直接前往本仓库 [**Releases 页面**](https://github.com/wowguhvvh/pet-break-keeper/releases/latest) 下载对应系统的安装包：

### Windows 10 / 11（64 位）
- **`Pet-Gatekeeper-1.1.0-Windows-Portable.exe`**（单文件绿色便携版，免安装，下载后双击即可运行）
- 提示：因未购置商业代码签名证书，Windows SmartScreen 首次运行若提示“保护你的电脑”，点击「更多信息」→「仍要运行」即可。

### macOS（Apple Silicon M1–M4 & Intel）
- 仓库已内置完整的 macOS 双架构打包配置（`arm64` + `x64` `.dmg`/`.zip`）及 GitHub Actions 自动构建模板（`.github/workflows/build-release.yml`）。
- 若 Releases 页面已有自动构建产物，可直接下载对应芯片安装包：
  - **Apple Silicon（M1 / M2 / M3 / M4）**：`Pet-Gatekeeper-1.1.0-macOS-arm64.dmg`（或 `.zip`）
  - **Intel Mac**：`Pet-Gatekeeper-1.1.0-macOS-x64.dmg`（或 `.zip`）
- 也可在任意 Mac 上克隆仓库直接运行或打包：`npm install && npm start`（或 `npm run dist:mac`）。
- 提示：因未接入付费 Apple Developer 公证（仅使用原生 ad-hoc 签名），首次打开若系统提示无法验证开发者，请在「访达 → 应用程序」中**右键应用 → 打开**，或在终端执行：
  ```bash
  xattr -cr "/Applications/Pet Gatekeeper.app"
  ```
  之后双击即可正常使用。

---

## 核心特性

- **6 只高清写实萌宠自动随机轮换陪伴**：
  - 🐈‍⬛ **走路小黑猫**（1080p 原画 + 本地 GPU `RMBG-1.4` 发丝级精抠透明 `.webm`）
  - 🐾 **摇尾小狗**（720p 超近景实拍 + `RMBG-1.4` 发丝级精抠透明 `.webm`）
  - 🦊 **探头小柯基**（1080p 局部高清 + `RMBG-1.4` 发丝级精抠透明 `.webm`）
  - 🐕 **散步小柴犬**（2.8K 局部高清 + `RMBG-1.4` 发丝级精抠透明 `.webm`）
  - 🐱 **大橘猫** & 🐶 **幼年小金毛**（高质透明 WebP 棚拍多姿态：进场 → 招手/互动 → 休息）
- **双模式提醒**：
  - **温柔陪伴模式（默认）**：屏幕右下 `620×420` 透明跑道，空白区域鼠标完全穿透不挡日常操作，悬停卡片或萌宠本体可摸头、推迟或跳过。
  - **全屏大宠物模式**：高清写实萌宠居中占据屏幕中央大舞台，紧凑倒计时胶囊条置于动物正下方贴近底部，按 `Esc` 或 `Ctrl + Shift + X`（macOS 为 `Cmd + Shift + X`）随时紧急退出；macOS 下支持覆盖全屏应用所在 Space，且不在调度中心暴露透明浮层。
- **极简外观双引擎 + 跨平台绿幕转透明工具**：
  - **写实随机**：零繁琐配置，每次提醒自动随机轮换不同猫狗与出场动效；
  - **自定义素材**：支持分别导入 **① 出场动作** 与 **② 趴睡陪伴**（`.webm` / `.mp4` / `.gif` / `.webp` / `.png`）；
  - 附带 `samples/` 下的两段近景纯绿幕猫狗 MP4 样本及一键转码工具（需本机 PATH 含 `ffmpeg`）：
    - **Windows**：直接将任意绿幕视频拖到 `tools/转换绿幕视频为透明萌宠.bat` 图标上；
    - **macOS / Linux**：终端执行 `./tools/greenscreen_to_webm.sh /路径/你的绿幕视频.mp4`。
- **原生双平台体验与稳态轻量化设计**：
  - **Windows**：禁用重型硬件 GPU 驱动栈削减约 140 MB 常驻私有内存；便携版开启「随 Windows 开机静默自启」自动指向便携 `.exe` 真实路径并以 `--silent` 静默驻留托盘；
  - **macOS**：保留原生 Metal/CoreAnimation 透明合成；顶部菜单栏使用自适应深浅色单色 Template 猫爪图标；面板关闭自动隐藏 Dock 仅驻留菜单栏，打开面板自动恢复 Dock 与原生菜单栏快捷键（`Cmd+C/V/W/Q`）；支持「随 macOS 登录静默自启」；
  - 控制面板失焦自动暂停预览视频（CPU 趋近 0%），关闭窗口异步安全销毁并回收缓存，内置损坏配置备份自愈、崩溃窗口回收与高频交互防竞态保护。

---

## 轻量化实测对比

| 运行场景 | 轻量化前 | 轻量化后 | 变化 |
| --- | --- | --- | --- |
| 打开控制面板（WorkingSet / 私有内存） | 454.9 MB / 318.7 MB（4 进程） | **~290 MB / ~195 MB** | 私有内存 **-39%** |
| 静默托盘常驻（WorkingSet / 私有内存） | 常驻含重型硬件 GPU 驱动栈 | **~205 MB / ~147 MB** | 省约 **140 MB**，CPU 趋近 **0%** |
| 独立打包 `.exe` 便携单文件体积 | 开发环境 297 MB | **78.83 MB（单文件免安装）** | 体积 **-73.5%** |
| 内置源码与全部高清素材（`src/`） | 7.49 MB | **5.30 MB** | 体积 **-29.2%** |

---

## 从源码运行与自行打包

```powershell
# 1. 安装依赖（国内网络建议配置 Electron 镜像）
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
npm install

# 2. 启动桌面应用（或直接双击根目录 启动萌宠休息助手.vbs 无黑框启动）
npm start

# 3. 运行语法检查、跨平台单元测试与真实主进程 E2E 回归
npm run check:syntax
npm test
npm run test:e2e

# 4. 打包发行产物（输出至 dist/）
npm run dist:win   # Windows 64 位单文件绿色便携 exe
npm run dist:mac   # macOS 需在 macOS 环境下构建 arm64 + x64 DMG/ZIP
```

---

## 开源二次开发与版权声明

- **上游项目与二次开发说明**：本项目受开源项目 [**`zokuzoku/cat-gatekeeper`**](https://github.com/zokuzoku/cat-gatekeeper)（MIT 源码协议）的产品创意与交互理念启发，面向 Windows 与 macOS 桌面场景完成了独立架构重构与二次开发（包括系统级空闲/锁屏/休眠监测、Electron 跨平台轻量化托盘/菜单栏常驻、透明鼠标穿透跑道与全屏 Space 覆盖、高清实拍发丝级抠图素材、绿幕一键转透明工具链及双平台自动打包）。
- **零复用原项目版权素材**：严格遵守原仓库 `ASSETS_LICENSE.md` 规定，**本仓库不包含、不分发原仓库任何保留版权的视频、图片或图标素材**。
- **第三方素材协议与署名**：本项目内置的实拍透明动物视频源自 Wikimedia Commons（CC0 / CC BY 4.0 / CC BY-SA 4.0），棚拍透明静态图整理自 PNGimg（个人与非商业免费用途）。完整逐项署名、原链接与协议清单请查阅 [**`NOTICE`**](./NOTICE) 与 [**`src/renderer/assets/pets/ATTRIBUTION.md`**](./src/renderer/assets/pets/ATTRIBUTION.md)。
- **开源协议**：本项目原创源码采用 [**MIT License**](./LICENSE) 开源。
