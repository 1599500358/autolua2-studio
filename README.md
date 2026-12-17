# AutoLua2 Studio

简体中文 | [English](README.en.md)

[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D6)](#环境要求)
[![Stack](https://img.shields.io/badge/Stack-Electron%20%7C%20TypeScript%20%7C%20Node.js-3178C6)](#核心模块)
[![License](https://img.shields.io/badge/License-MIT-blue)](LICENSE.txt)

**AutoLua2 Studio** 是 **[AutoLua2](https://github.com/1599500358/autolua2)** 的配套原生桌面集成开发环境（IDE），覆盖 **脚本编写 → 设备连接与一键激活 → 远程调试 → 图色与控件采集 → UI 预览 → 零 SDK 秒级打包独立 APK** 的完整工作流。

应用默认移除无关的第三方云端服务与内置聊天端点，扩展市场指向 Open VSX，所有设备通信与打包构建均在本地完成。

---

## 核心特性

### 1. 设备发现与一键连接
- **自动 ADB 管理**：自动检测 USB 设备，支持无线 ADB（IP:Port）连接与断开；读取设备型号、Android SDK 版本、ABI 列表、分辨率以及已安装的 Agent 与独立脚本包（支持任意自定义 `applicationId`）。
- **自动安装与升级 Agent**：内置最新 `autolua2-agent.apk`，连接未安装设备时自动推送安装，检测到旧版本时自动升级覆盖（`autolua2.autoUpgradeAgent`）；支持按需自动授予悬浮窗等常用权限。
- **一键免 Root 激活**：内置 ADB Shell（UID 2000）引擎激活命令，自动轮询设备抽象 UDS 监听状态（最长 10 秒），冷启动慢的设备也能稳定接入。
- **专属侧边栏视图**：提供 **设备（Devices）**、**项目（Projects）** 与 **控制（Control）** 三个原生工作台面板，实时同步脚本运行状态。

### 2. 远程执行与 Lua 5.4 调试（协议 v2）
- **可靠通信与隔离执行**：16 MiB 帧长上限、错误令牌快速鉴权失败（`AuthError`）、协议 v2 能力协商；支持 `debug_bootstrap` 与 `transient` 瞬态执行隔离，确保图色测试或辅助探测不会覆盖主脚本。
- **完整运行控制**：运行、真暂停、恢复、停止（极速中断），支持 Lua 5.4 远程断点与单步调试（`luaDebugHook`）。
- **按需文件服务与热重载**：设备端 `require()` 与 `loadresource()`（含数 MB 大资源）直接经调试通道从本地工作区实时拉取，无需反复打包推送；保存 `ui/*.lua` 时支持自动触发 UI 热重载（`autolua2.autoReloadUiOnSave`）。
- **结构化日志与 Logcat**：在协议 v2 下严格区分 `d / i / w / e` 日志级别（普通输出含 `stack traceback:` 不误标错误），并支持一键开关设备 `logcat` 实时流。
- **开发体验内置**：自带完整 Lua 5.4.7 引擎 API 类型定义（`autolua2Types.ts`）与项目脚手架模板。

### 3. 内置可视化辅助工具
- **图色助手（Color Assistant）**：
  - 实时离环 JPEG 投屏（LiveMirror，不阻塞运行中的脚本）。
  - 内置交互式远程操控工具（点击、滑动与系统按键栏）。
  - 多点取色、偏色与扫描方向配置、四角透明抠图裁剪。
  - 自定义代码生成模板（支持 `{{name}}`、`{{feature}}`、`{{absFeature}}`、`{{sim}}`、`{{order}}` 等占位符）。
  - 一键在真机/模拟器执行 `findImage` 找图与 ML Kit 中文 OCR 实测，并在画布上叠加命中框。
- **控件检查器（Node Inspector）**：
  - 优先通过协议 v2 `DumpNode` 快速抓取完整节点树（无调试连接时自动回退 ADB `uiautomator`）。
  - 截图与控件边界同步高亮联动，支持查看属性与生成 `UiSelector` 代码。
- **声明式 UI 预览器（UI Designer）**：
  - 支持对项目 `ui.json` / `ui/ui.json` 进行实时可视化预览与编辑，并在底部状态栏提供 `UI预览` 快捷入口。

### 4. 零 SDK 极速打包与发布（Build Pane）
- **亚秒级模板重打包（无需 Android SDK / JDK / Gradle）**：
  - 基于预置 Release 模板 APK，直接通过纯 Node.js 完成二进制 `AndroidManifest.xml`（AXML）修补（`applicationId`、`appName`、`versionName`、`versionCode`）、桌面图标替换、启动图与悬浮球图标打包，以及 SHA-256 构建摘要写入。
  - 内置纯 Node.js **ZIP 对齐** 与 **APK Signature Scheme v1 (JAR) + v2** 签名器，同时支持传入自定义 JKS / PKCS12 密钥库调用 `apksigner` 签名；签名密码通过系统 `ISecretStorageService` 安全存储。
- **脚本保护（字节码 + 加密）**：
  - 内置 Lua 5.4.7 `luac.exe`（Windows x64），勾选后自动将 `src/*.lua` 编译为去符号字节码（`luac -s`）。
  - 支持 **AL2E ChaCha20** 加密（`luaCrypto.ts`），与 `autolua2` 引擎原生内存解密无缝配合；`ui/` 目录保持明文。
- **Gradle 源码构建模式**：需要自定义 ABI、开启内置 OCR 或构建 Debug 独立包时，可一键切换至 Gradle 源码构建（`gradleRunner.ts`）。
- **独立 Debug 热推与增量同步**：
  - `deployViaAdb`：基于清单清理旧文件并保留 `preserveConfigPaths`（默认 `res/config.json`），自动拒绝向 Release 签名包热推。
  - `syncIncrementalRes`：按 SHA-256 增量同步 `res/`（仅上传新增/修改、删除已移除文件，自动跳过 `config.json` 与 `presets/`），推送至 `/Android/data/` 后自动补齐 `ug+rw` 权限。
  - 支持直接从设备拉取 `res/config.json` 到本地。

---

## 预置资源（`resources/autolua2/`）

仓库随附开箱即用的运行与打包资源，无需自行编译即可联调与打包 Release 独立 APK：

| 文件 | 说明 |
|---|---|
| `autolua2-agent.apk` / `agent-meta.json` | 联调版 Agent（`v0.3.0`，`arm64-v8a` + `x86_64`，含中文 OCR） |
| `templates/standalone-release-arm64-v8a-noocr.apk` | `arm64-v8a` 精简独立 Release 模板 |
| `templates/standalone-release-x86_64-noocr.apk` | `x86_64` 精简独立 Release 模板 |
| `templates/manifest.json` | 预置模板元数据与 SHA-256 清单 |
| `luac.exe` | 预编译 Lua 5.4.7 字节码编译器（Windows x64） |

> 如需更新预置 APK 与模板，请在 [autolua2](https://github.com/1599500358/autolua2) 仓库根目录运行 `node build_templates.mjs`。

---

## 常用配置项

| 设置键 | 默认值 | 说明 |
|---|---|---|
| `autolua2.defaultPort` | `8176` | 设备调试服务默认 TCP 端口 |
| `autolua2.defaultToken` | `AutoLuaByLiZhi` | 调试服务默认认证令牌 |
| `autolua2.adbPath` | `""` | `adb` 路径（留空自动检测） |
| `autolua2.engineRepoPath` | `""` | `autolua2` 安卓源码仓库路径（Gradle 模式与自定义构建时使用） |
| `autolua2.autoUpgradeAgent` | `true` | ADB 连接时自动升级旧版 Agent |
| `autolua2.autoGrantPermissionsOnConnect` | `false` | 连接时自动授予悬浮窗等权限 |
| `autolua2.autoReloadUiOnSave` | `true` | 保存 `ui/*.lua` 时自动热重载 UI |
| `autolua2.enableBreakpoints` | `true` | 调试模式下启用 Lua 5.4 断点与单步 |
| `autolua2.screenshotMethod` | `auto` | 截图方式：`auto` / `debug` / `adb` |
| `autolua2.defaultSimilarity` | `0.9` | 图色助手默认相似度（`0.0 ~ 1.0`） |

---

## 核心模块

```text
src/vs/
├── platform/autolua2/
│   ├── common/
│   │   ├── autolua2.ts                 # 协议常量、请求类型与公共辅助
│   │   ├── autolua2Types.ts            # 内置 Lua 5.4.7 API 类型定义
│   │   ├── autolua2TypesModel.ts       # 设备、状态与 package.json 模型
│   │   ├── luaDebugHook.ts             # Lua 5.4 远程断点与单步调试钩子
│   │   └── templates.ts                # 项目脚手架模板
│   └── node/
│       ├── autolua2BackendService.ts   # 主进程核心后端服务（设备/调试/打包/同步）
│       ├── adbManager.ts               # ADB 发现、转发、激活、热推与文件拉取
│       ├── debugClient.ts              # 协议 v2 TCP 客户端
│       ├── framing.ts / proto.ts       # 16 MiB 帧编解码与协议消息
│       ├── apkRepackager.ts            # 零 SDK 模板极速重打包
│       ├── axmlPatcher.ts              # AndroidManifest.xml 二进制修补
│       ├── apkSigner.ts                # ZIP 对齐 + 纯 Node v1/v2 与 apksigner 签名
│       ├── luaCrypto.ts                # luac 字节码编译与 AL2E ChaCha20 加密
│       └── gradleRunner.ts             # Gradle 源码构建执行器
└── workbench/contrib/autolua2/browser/
    ├── autoLua2.contribution.ts        # 视图、编辑器、设置与状态栏注册
    ├── autoLua2Commands.ts             # 命令面板与快捷键绑定
    ├── autoLua2Views.ts                # 设备 / 项目 / 控制侧边栏
    ├── autoLua2Debug.ts                # 调试适配器桥接
    ├── colorAssistantEditorPane.ts     # 图色助手与实时投屏控机
    ├── nodeInspectorEditorPane.ts      # 控件检查器
    ├── uiDesignerEditorPane.ts         # 声明式 UI 预览器
    └── buildEditorPane.ts              # 打包与签名配置面板
```

---

## 从源码构建与运行

### 环境要求
- Node.js 24.x
- `pnpm`（12.x，见 `package.json` `packageManager`）
- 对应平台的 C/C++ 与 Python 编译工具链（用于安装原生 Node 模块）

### 安装与启动

```bash
git clone https://github.com/1599500358/autolua2-studio.git
cd autolua2-studio

# 安装依赖
pnpm install

# 快速转译客户端代码
node build/next/index.ts transpile

# 类型检查
pnpm run typecheck-client

# 启动开发版（Windows）
scripts/code.bat

# 启动开发版（macOS / Linux）
./scripts/code.sh
```

---

## 配套项目

- **[AutoLua2](https://github.com/1599500358/autolua2)**：Android 端 C++ / Lua 5.4.7 自动化引擎、联调 Agent 与单项目独立打包框架。

---

## 开源协议

本项目基于开源编辑器框架构建，遵循 [MIT License](LICENSE.txt) 开源协议（详见仓库根目录 `LICENSE.txt`）。
