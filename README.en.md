# AutoLua2 Studio

[简体中文](README.md) | English

[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D6)](#requirements)
[![Stack](https://img.shields.io/badge/Stack-Electron%20%7C%20TypeScript%20%7C%20Node.js-3178C6)](#key-modules)
[![License](https://img.shields.io/badge/License-MIT-blue)](LICENSE.txt)

**AutoLua2 Studio** is the companion native desktop IDE for **[AutoLua2](https://github.com/1599500358/autolua2)**, covering the complete workflow from **script authoring → device discovery & activation → remote debugging → color & node inspection → UI preview → zero-SDK sub-second APK packaging**.

Unrelated third-party cloud endpoints and built-in chat services are disabled by default, the extension marketplace points to Open VSX, and all device communication and APK builds run locally.

---

## Key Features

### 1. Device Discovery & One-Click Connection
- **Integrated ADB Management**: Discovers USB devices automatically, supports wireless ADB (`host:port`) connect/disconnect, and inspects model, Android SDK level, ABI list, resolution, installed Agent, and standalone packages (including arbitrary custom `applicationId`s).
- **Auto-Install & Auto-Upgrade Agent**: Bundles `autolua2-agent.apk` to install on fresh devices and automatically upgrade outdated Agent versions on connect (`autolua2.autoUpgradeAgent`), with optional automatic overlay/runtime permission grants.
- **One-Click Rootless Activation**: Launches the ADB Shell (UID 2000) engine server directly and polls the device's abstract UDS listener (up to 10 seconds) so slow cold starts connect reliably.
- **Dedicated Sidebar Views**: Native **Devices**, **Projects**, and **Control** panes synchronized in real time with worker state.

### 2. Remote Execution & Lua 5.4 Debugging (Protocol v2)
- **Reliable Transport & Isolation**: 16 MiB frame limit, fast-fail authentication (`AuthError`), and protocol v2 negotiation. Supports `debug_bootstrap` and `transient` execution so probe snippets never overwrite the user's main script.
- **Full Lifecycle Control**: Run, true pause, resume, and fast stop/interrupt, plus Lua 5.4 remote breakpoints and stepping (`luaDebugHook`).
- **On-Demand Workspace Serving & Hot Reload**: Resolves `require()` and `loadresource()` (including multi-megabyte assets) straight from your local PC workspace over the debug channel. Automatically reloads `ui/*.lua` on save (`autolua2.autoReloadUiOnSave`).
- **Structured Logs & Logcat**: Preserves `d / i / w / e` levels accurately under protocol v2 (plain output containing `stack traceback:` is never misclassified as an error) and provides one-click live `logcat` streaming.
- **Built-In Authoring Aids**: Ships with Lua 5.4.7 engine API type definitions (`autolua2Types.ts`) and starter project templates.

### 3. Built-In Visual Tools
- **Color & Vision Assistant (`ColorAssistantEditorPane`)**:
  - Live off-loop JPEG screen mirroring (`LiveMirror`) without blocking a running script.
  - Interactive remote control (tap, swipe, and system key bar).
  - Multi-point color picking, configurable cast color and scan order, and 4-corner transparent image cropping.
  - Customizable code-generation templates (`{{name}}`, `{{feature}}`, `{{absFeature}}`, `{{sim}}`, `{{order}}`, etc.).
  - Live on-device `findImage` and ML Kit Chinese OCR verification with canvas bounding-box overlays.
- **Node Inspector (`NodeInspectorEditorPane`)**:
  - Captures full UI hierarchies via protocol v2 `DumpNode` (automatically falling back to ADB `uiautomator` when disconnected).
  - Synchronized screenshot and bounds overlay, attribute inspector, and `UiSelector` snippet generation.
- **Declarative UI Preview (`UiDesignerEditorPane`)**:
  - Live preview and editing for `ui.json` / `ui/ui.json`, accessible directly from the status bar.

### 4. Zero-SDK Fast Packaging & Deployment (`BuildEditorPane`)
- **Sub-Second Template Repackaging (No Android SDK / JDK / Gradle Required)**:
  - Repackages prebuilt Release template APKs in pure Node.js: patches binary `AndroidManifest.xml` (AXML) for `applicationId`, `appName`, `versionName`, and `versionCode`, replaces the launcher icon, bundles splash and floating-ball icons, and embeds a SHA-256 build stamp.
  - Pure-Node **ZIP alignment** and **APK Signature Scheme v1 (JAR) + v2** signing out of the box, or custom JKS / PKCS12 signing via `apksigner` with credentials stored securely in `ISecretStorageService`.
- **Script Protection (Bytecode + Encryption)**:
  - Bundles Lua 5.4.7 `luac.exe` (Windows x64) to compile `src/*.lua` into stripped bytecode (`luac -s`).
  - Optional **AL2E ChaCha20** encryption (`luaCrypto.ts`), matched directly by `autolua2`'s native in-memory decryptor; `ui/` files remain plaintext.
- **Gradle Source Build Mode**: Switch seamlessly to full Gradle builds (`gradleRunner.ts`) whenever you need custom ABIs, bundled OCR, or standalone Debug APKs.
- **Standalone Debug Hot-Push & Incremental Sync**:
  - `deployViaAdb`: Manifest-based stale-file cleanup with `preserveConfigPaths` (default `res/config.json`); safely rejects Release APKs.
  - `syncIncrementalRes`: SHA-256 differential sync for `res/` (uploads only new/modified files, deletes removed ones, skips `config.json` and `presets/`), automatically applying `chmod ug+rw` when pushing under `/Android/data/`.
  - Pull `res/config.json` directly from the device back to the workspace.

---

## Bundled Artifacts (`resources/autolua2/`)

The repository includes ready-to-use runtime and packaging artifacts so you can debug and repackage Release APKs right away:

| File | Description |
|---|---|
| `autolua2-agent.apk` / `agent-meta.json` | Debug Agent (`v0.3.0`, `arm64-v8a` + `x86_64`, includes Chinese OCR) |
| `templates/standalone-release-arm64-v8a-noocr.apk` | Lean `arm64-v8a` standalone Release template |
| `templates/standalone-release-x86_64-noocr.apk` | Lean `x86_64` standalone Release template |
| `templates/manifest.json` | Template metadata and SHA-256 manifest |
| `luac.exe` | Prebuilt Lua 5.4.7 bytecode compiler (Windows x64) |

> To refresh the bundled Agent and templates, run `node build_templates.mjs` from the root of the [autolua2](https://github.com/1599500358/autolua2) repository.

---

## Key Settings

| Setting | Default | Description |
|---|---|---|
| `autolua2.defaultPort` | `8176` | Default TCP port for the device debug service |
| `autolua2.defaultToken` | `AutoLuaByLiZhi` | Default authentication token |
| `autolua2.adbPath` | `""` | Path to `adb` (auto-detected when empty) |
| `autolua2.engineRepoPath` | `""` | Path to the `autolua2` Android repository (for Gradle builds) |
| `autolua2.autoUpgradeAgent` | `true` | Automatically upgrade outdated Agent APKs on ADB connect |
| `autolua2.autoGrantPermissionsOnConnect` | `false` | Automatically grant overlay/runtime permissions on connect |
| `autolua2.autoReloadUiOnSave` | `true` | Automatically hot-reload `ui/*.lua` on save |
| `autolua2.enableBreakpoints` | `true` | Enable Lua 5.4 breakpoints and stepping during debug |
| `autolua2.screenshotMethod` | `auto` | Screenshot capture method: `auto`, `debug`, or `adb` |
| `autolua2.defaultSimilarity` | `0.9` | Default color/vision similarity (`0.0 ~ 1.0`) |

---

## Key Modules

```text
src/vs/
├── platform/autolua2/
│   ├── common/
│   │   ├── autolua2.ts                 # Protocol constants, request types, and shared helpers
│   │   ├── autolua2Types.ts            # Built-in Lua 5.4.7 API type definitions
│   │   ├── autolua2TypesModel.ts       # Device, state, and package.json models
│   │   ├── luaDebugHook.ts             # Lua 5.4 remote breakpoint and stepping hook
│   │   └── templates.ts                # Starter project templates
│   └── node/
│       ├── autolua2BackendService.ts   # Main-process service (devices, debug, build, sync)
│       ├── adbManager.ts               # ADB discovery, forwarding, activation, hot-push, pull
│       ├── debugClient.ts              # Protocol v2 TCP client
│       ├── framing.ts / proto.ts       # 16 MiB framing and protocol serialization
│       ├── apkRepackager.ts            # Zero-SDK template repackager
│       ├── axmlPatcher.ts              # Binary AndroidManifest.xml patcher
│       ├── apkSigner.ts                # ZIP aligner + pure-Node v1/v2 & apksigner signing
│       ├── luaCrypto.ts                # luac compilation and AL2E ChaCha20 encryption
│       └── gradleRunner.ts             # Gradle source-build runner
└── workbench/contrib/autolua2/browser/
    ├── autoLua2.contribution.ts        # Views, editors, settings, and status bar wiring
    ├── autoLua2Commands.ts             # Commands and keybindings
    ├── autoLua2Views.ts                # Devices / Projects / Control sidebar views
    ├── autoLua2Debug.ts                # Debug adapter bridge
    ├── colorAssistantEditorPane.ts     # Color assistant and live remote control
    ├── nodeInspectorEditorPane.ts      # Node hierarchy inspector
    ├── uiDesignerEditorPane.ts         # Declarative UI previewer
    └── buildEditorPane.ts              # Packaging and signing pane
```

---

## Building from Source

### Requirements
- Node.js 24.x
- `pnpm` (12.x, see `packageManager` in `package.json`)
- Native C/C++ toolchain and Python for building native Node modules

### Install & Launch

```bash
git clone https://github.com/1599500358/autolua2-studio.git
cd autolua2-studio

# Install dependencies
pnpm install

# Transpile client sources
node build/next/index.ts transpile

# Type-check
pnpm run typecheck-client

# Launch in development mode (Windows)
scripts/code.bat

# Launch in development mode (macOS / Linux)
./scripts/code.sh
```

---

## Companion Repository

- **[AutoLua2](https://github.com/1599500358/autolua2)**: Android C++ / Lua 5.4.7 automation engine, debug Agent, and single-project standalone packaging runtime.

---

## License

Built on an open-source editor foundation and licensed under the [MIT License](LICENSE.txt). See `LICENSE.txt` for full details.
