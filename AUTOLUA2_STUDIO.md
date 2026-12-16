# AutoLua2 Studio (Code - OSS 1.150.0 源码改造版)

基于开源 `microsoft/vscode` (`1.150.0`，MIT 协议) 直接深度改造的独立桌面 IDE，**无需安装外部插件**，所有 AutoLua2 功能已原生编译进工作台与 `sharedProcess` 后端。

## 改造清单

### 1. 品牌、图标与默认工作台
- `product.json`：重命名为 **AutoLua2 Studio**（`applicationName: "autolua2-studio"`、`dataFolderName: ".autolua2-studio"`、独立 Windows GUID 与 `autolua2-studio://` 协议，不与本机 VS Code 冲突）；移除多余内置 JS 调试扩展下载与语音/Copilot 自动更新；接入 Open VSX 插件市场（可直接安装 `sumneko.lua` 与中文语言包）。
- 图标与水印：替换 `resources/win32/code.ico`（16/24/32/48/64/128/256）、`code_70x70.png`、`code_150x150.png`、`VisualElementsManifest.xml`、`resources/linux/code.png`、`src/vs/workbench/browser/media/code-icon.svg`、`src/vs/workbench/browser/parts/editor/media/letterpress-{dark,light,hcDark,hcLight}.svg`。
- 默认侧边栏与空白页水印：将 `Explorer` 调整为 `order: 1 / isDefault: false`，让 **AutoLua2 Studio**（`workbench.view.autolua2`）成为默认首页侧边栏（`order: 0`）；在空白编辑器水印区加入新建项目、打开图色助手、运行项目、扫描/添加设备快捷入口。
- 默认配置（`autoLua2.contribution.ts`）：关闭遥测（`telemetry.telemetryLevel: "off"`）、关闭 AI 聊天引导（`chat.disableAIFeatures: true`）、启用自定义标题栏与顶部快捷工具栏。
- 顶部标题栏快捷控制（`MenuId.TitleBarAdjacentCenter`）：直接在窗口顶部提供运行/停止、断点调试、下发项目、图色助手按钮。

### 2. 原生 `sharedProcess` Node 后端 (`src/vs/platform/autolua2/`)
- 通过 VS Code 原生 IPC 通道 `autolua2`（`ProxyChannel`）暴露给工作台，完全脱离扩展宿主且不阻塞渲染线程：
  - `node/framing.ts`、`node/proto.ts`：零依赖 Protobuf3 编解码与 5 字节大端 TCP 帧解析。
  - `node/debugClient.ts`、`node/uiDebugClient.ts`：完整对接 AutoLua2 调试协议（端口 `8176` / 令牌 `AutoLuaByLiZhi`、`kGetCode`/`kGetResource`/`102-103`、截图、MLN UI 热重载）。
  - `node/discovery.ts`、`node/httpDeploy.ts`：UDP 局域网扫描与 HTTP `POST /<projectName>` ZIP 下发。
  - `node/zip.ts`：复用 VS Code 自带 `yazl` 打包扁平 POSIX 根目录 ZIP 并计算与 Gradle 一致的 SHA-256 stamp（不改动 `package.json` 依赖与 `pnpm-lock.yaml`）。
  - `node/adbManager.ts`、`node/projectCore.ts`：ADB 设备管理、端口转发（自动适配模拟器 NAT 内网 IP）、直推完整版/独立版、Logcat、3 套项目模板与校验。
  - `common/autolua2Types.ts`：内嵌完整 `autolua2.d.lua` LuaLS 类型定义。

### 3. 原生工作台前端 (`src/vs/workbench/contrib/autolua2/`)
- `browser/autoLua2Views.ts`：3 个原生 `ViewPane`（脚本控制与状态、项目管理、设备管理），全部使用 `dom.$` / `dom.append` / `dom.clearNode` 构建（零 `.innerHTML`，满足 Trusted Types `tsec` 约束）。
- `browser/colorAssistantEditorPane.ts`：**原生 `EditorPane` 图色助手**（无 Webview），直接操作 Canvas2D、15×15 放大镜、4 工具、8 手柄 ROI、裁图保存 `res/`、20 张历史胶片条、双图对比与动态点过滤、掩码预览、精确复刻 `autolua_vision` 匹配/批量测试、反解析 5 类图色代码、11 种代码模板、特征库持久化、真机测试与二次确认远程点击。
- `browser/autoLua2Debug.ts`：原生 `AbstractDebugAdapter` + `IDebugAdapterFactory` + `IDebugConfigurationProvider`（`type: "autolua2"`），配合 `extensions/lua/package.json` 内置断点与调试器声明及 15 条 Lua 代码片段。

## 构建与运行

### 环境要求（Windows x64）
- Node.js `v24.22.3`（与 `.nvmrc` 一致）+ `pnpm@12.16.0`（加入 `PATH`）
- Python `3.12` + `setuptools`（加入 `PATH`，或通过 `PYTHON` / `npm_config_python` 指定）
- **Visual Studio Build Tools**（需管理员安装：使用 C++ 的桌面开发 + Windows 11 SDK 26100 + x64/x86 Spectre 缓解库 / ATL / MFC）
- Android SDK `platform-tools`（可选，用于 ADB 调试，需在 `PATH` 中或在设置中指定 `adb` 路径）
- 如需通过代理下载依赖，可按需设置 `HTTP_PROXY` / `HTTPS_PROXY` 及 `NODE_USE_ENV_PROXY=1`。

### 开发模式启动
```bat
set PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
set NODE_OPTIONS=--max-old-space-size=8192
pnpm install --frozen-lockfile
pnpm run electron
node build/next/build-fast.ts --client-only
set VSCODE_SKIP_PRELAUNCH=1
scripts\code.bat
```
（自动安装依赖、下载 Electron、转译 `out/` 并启动 `.build\electron\AutoLua2 Studio.exe`；也可在本地自行编写 `launch_dev.bat`，该文件名已加入 `.gitignore`。）

### 打包独立 Windows x64 桌面目录
```bat
set PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
set NODE_OPTIONS=--max-old-space-size=8192
pnpm install --frozen-lockfile
pnpm run gulp vscode-win32-x64
```
（输出至仓库上级目录的 `..\VSCode-win32-x64`；也可在本地自行编写 `build_win64.bat`，该文件名已加入 `.gitignore`。）
