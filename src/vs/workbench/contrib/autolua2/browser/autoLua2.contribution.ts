/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { localize, localize2 } from '../../../../nls.js';
import {
	ConfigurationScope,
	Extensions as ConfigurationExtensions,
	IConfigurationRegistry,
} from '../../../../platform/configuration/common/configurationRegistry.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { DEFAULT_DEBUG_PORT, DEFAULT_DEBUG_TOKEN, DEFAULT_EXCLUDE_PATTERNS } from '../../../../platform/autolua2/common/autolua2.js';
import { formatAleState } from '../../../../platform/autolua2/common/autolua2TypesModel.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { IWorkbenchContribution, WorkbenchPhase, registerWorkbenchContribution2 } from '../../../common/contributions.js';
import { EditorExtensions } from '../../../common/editor.js';
import {
	IViewContainersRegistry,
	IViewsRegistry,
	ViewContainerLocation,
	Extensions as ViewExtensions,
} from '../../../common/views.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { IDebugService } from '../../debug/common/debug.js';
import { registerAutoLua2Commands } from './autoLua2Commands.js';
import { AutoLua2DebugAdapterFactory, AutoLua2DebugConfigurationProvider } from './autoLua2Debug.js';
import { IAutoLua2WorkbenchService, baseNameFsPath, dirNameFsPath, isWorkerBusyState, joinFsPath } from './autoLua2Service.js';
import {
	AUTOLUA2_CONTROL_VIEW_ID,
	AUTOLUA2_DEVICES_VIEW_ID,
	AUTOLUA2_PROJECTS_VIEW_ID,
	AUTOLUA2_VIEWLET_ID,
	AutoLua2ControlViewPane,
	AutoLua2DevicesViewPane,
	AutoLua2ProjectsViewPane,
	AutoLua2ViewPaneContainer,
	autoLua2ViewIcon,
} from './autoLua2Views.js';
import { BuildEditorInput } from './buildEditorInput.js';
import { BuildEditorPane } from './buildEditorPane.js';
import { ColorAssistantEditorInput } from './colorAssistantEditorInput.js';
import { ColorAssistantEditorPane } from './colorAssistantEditorPane.js';
import { NodeInspectorEditorInput } from './nodeInspectorEditorInput.js';
import { NodeInspectorEditorPane } from './nodeInspectorEditorPane.js';
import { UiDesignerEditorInput } from './uiDesignerEditorInput.js';
import { UiDesignerEditorPane } from './uiDesignerEditorPane.js';

// 1. Register configuration schema & AutoLua2 Studio defaults
const configRegistry = Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration);
configRegistry.registerConfiguration({
	id: 'autolua2',
	order: 100,
	title: localize('autolua2.config.title', "AutoLua2 Studio"),
	type: 'object',
	properties: {
		'autolua2.defaultPort': {
			type: 'integer',
			default: DEFAULT_DEBUG_PORT,
			description: localize('autolua2.defaultPort', "AutoLua2 调试服务默认端口（与 App Constants.DEBUG_PORT 一致）"),
		},
		'autolua2.defaultToken': {
			type: 'string',
			default: DEFAULT_DEBUG_TOKEN,
			description: localize('autolua2.defaultToken', "AutoLua2 调试服务默认认证令牌"),
		},
		// Executable / build-tool paths: machine scope + restricted so that a workspace
		// `.vscode/settings.json` can never point Studio at an arbitrary executable.
		'autolua2.adbPath': {
			type: 'string',
			default: '',
			scope: ConfigurationScope.MACHINE,
			restricted: true,
			description: localize('autolua2.adbPath', "adb 可执行文件路径（留空则自动从 PATH / ANDROID_HOME 检测）"),
		},
		'autolua2.engineRepoPath': {
			type: 'string',
			default: '',
			scope: ConfigurationScope.MACHINE,
			restricted: true,
			description: localize('autolua2.engineRepoPath', "autolua2 安卓源码仓库路径（用于一键打包独立 APK，留空自动检测）"),
		},
		'autolua2.agentApkPath': {
			type: 'string',
			default: '',
			scope: ConfigurationScope.MACHINE,
			restricted: true,
			description: localize('autolua2.agentApkPath', "AutoLua2 Agent 联调版 APK 路径（连接未安装设备时自动安装；留空则自动从 engineRepoPath/app/build/outputs/apk/agent/ 查找）"),
		},
		'autolua2.fullApkPath': {
			type: 'string',
			default: '',
			scope: ConfigurationScope.MACHINE,
			restricted: true,
			deprecationMessage: localize('autolua2.fullApkPath.deprecated', "已更名为 autolua2.agentApkPath，请迁移配置。"),
			description: localize('autolua2.fullApkPath', "兼容旧配置：等价于 autolua2.agentApkPath"),
		},
		'autolua2.autoGrantPermissionsOnConnect': {
			type: 'boolean',
			default: false,
			description: localize('autolua2.autoGrantPermissionsOnConnect', "通过 ADB 连接设备时，若检测到 AutoLua2 Agent 缺少悬浮窗权限，自动通过 appops/pm 授予"),
		},
		'autolua2.autoUpgradeAgent': {
			type: 'boolean',
			default: true,
			description: localize('autolua2.autoUpgradeAgent', "通过 ADB 连接设备时，若设备已安装的 AutoLua2 Agent 版本低于随 Studio 预置的版本，自动升级覆盖"),
		},
		'autolua2.autoReloadUiOnSave': {
			type: 'boolean',
			default: true,
			description: localize('autolua2.autoReloadUiOnSave', "UI 热重载调试连接时，保存 ui/ 目录下的 .lua 文件自动推送重载"),
		},
		'autolua2.enableBreakpoints': {
			type: 'boolean',
			default: true,
			description: localize('autolua2.enableBreakpoints', "调试模式下是否启用 Lua 5.4 远程断点与单步调试"),
		},
		'autolua2.screenshotMethod': {
			type: 'string',
			enum: ['auto', 'debug', 'adb'],
			default: 'auto',
			description: localize('autolua2.screenshotMethod', "图色助手截图方式：auto（ADB 转发优先 ADB，直连 TCP 优先调试协议）/ debug / adb"),
		},
		'autolua2.defaultSimilarity': {
			type: 'number',
			minimum: 0,
			maximum: 1,
			default: 0.9,
			description: localize('autolua2.defaultSimilarity', "图色助手默认相似度（0.0 ~ 1.0）"),
		},
		'autolua2.defaultCastColor': {
			type: 'string',
			default: '101010',
			description: localize('autolua2.defaultCastColor', "图色助手默认偏色（6位十六进制 SRSGSB）"),
		},
		'autolua2.defaultFindOrder': {
			type: 'integer',
			enum: [0, 1, 2, 3, 4, 5, 6, 7],
			default: 4,
			description: localize('autolua2.defaultFindOrder', "图色助手默认查找方向（4=从左到右从上到下，1=引擎默认）"),
		},
		'autolua2.colorAssistant.customTemplate': {
			type: 'string',
			default: '',
			description: localize('autolua2.customTemplate', "自定义代码生成模板，支持 {{name}} {{x1}} {{y1}} {{x2}} {{y2}} {{w}} {{h}} {{firstColor}} {{feature}} {{absFeature}} {{lrOffsets}} {{sim}} {{order}} {{orderConst}}"),
		},
		'autolua2.excludePatterns': {
			type: 'array',
			items: { type: 'string' },
			default: [...DEFAULT_EXCLUDE_PATTERNS],
			description: localize('autolua2.excludePatterns', "打包/下发项目 ZIP 时默认排除的文件或目录"),
		},
	},
});

configRegistry.registerDefaultConfigurations([{
	overrides: {
		'telemetry.telemetryLevel': 'off',
		'chat.disableAIFeatures': true,
		'workbench.startupEditor': 'none',
		'window.titleBarStyle': 'custom',
		'window.commandCenter': true,
		'workbench.colorTheme': 'Default Dark Modern',
	},
}]);

// 2. Register Activity Bar ViewContainer as the default sidebar (#1 at order 0)
const viewContainerRegistry = Registry.as<IViewContainersRegistry>(ViewExtensions.ViewContainersRegistry);
const autoLua2Container = viewContainerRegistry.registerViewContainer({
	id: AUTOLUA2_VIEWLET_ID,
	title: localize2('autolua2.viewContainer', "AutoLua2 Studio"),
	ctorDescriptor: new SyncDescriptor(AutoLua2ViewPaneContainer),
	storageId: 'workbench.autolua2.views.state',
	icon: autoLua2ViewIcon,
	alwaysUseContainerInfo: true,
	order: 0,
	openCommandActionDescriptor: {
		id: AUTOLUA2_VIEWLET_ID,
		title: localize2('autolua2.viewContainer', "AutoLua2 Studio"),
		mnemonicTitle: '&&AutoLua2',
		keybindings: { primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyA },
		order: 0,
	},
}, ViewContainerLocation.Sidebar, { isDefault: true });

// 3. Register 3 native ViewPanes
const viewsRegistry = Registry.as<IViewsRegistry>(ViewExtensions.ViewsRegistry);
viewsRegistry.registerViews([
	{
		id: AUTOLUA2_CONTROL_VIEW_ID,
		name: localize2('autolua2.view.control', "脚本控制与状态"),
		ctorDescriptor: new SyncDescriptor(AutoLua2ControlViewPane),
		containerIcon: autoLua2ViewIcon,
		order: 0,
		canToggleVisibility: true,
		collapsed: false,
	},
	{
		id: AUTOLUA2_PROJECTS_VIEW_ID,
		name: localize2('autolua2.view.projects', "项目管理"),
		ctorDescriptor: new SyncDescriptor(AutoLua2ProjectsViewPane),
		containerIcon: autoLua2ViewIcon,
		order: 1,
		canToggleVisibility: true,
		collapsed: false,
	},
	{
		id: AUTOLUA2_DEVICES_VIEW_ID,
		name: localize2('autolua2.view.devices', "设备管理"),
		ctorDescriptor: new SyncDescriptor(AutoLua2DevicesViewPane),
		containerIcon: autoLua2ViewIcon,
		order: 2,
		canToggleVisibility: true,
		collapsed: false,
	},
], autoLua2Container);

// 4. Register native EditorPanes (Color Assistant, Build APK, Node Inspector)
const editorPaneRegistry = Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane);
editorPaneRegistry.registerEditorPane(
	EditorPaneDescriptor.create(
		ColorAssistantEditorPane,
		ColorAssistantEditorPane.ID,
		localize('autolua2.colorAssistant.paneName', "AutoLua2 图色助手")
	),
	[new SyncDescriptor(ColorAssistantEditorInput)]
);
editorPaneRegistry.registerEditorPane(
	EditorPaneDescriptor.create(
		BuildEditorPane,
		BuildEditorPane.ID,
		localize('autolua2.buildEditor.paneName', "AutoLua2 打包独立 APK")
	),
	[new SyncDescriptor(BuildEditorInput)]
);
editorPaneRegistry.registerEditorPane(
	EditorPaneDescriptor.create(
		NodeInspectorEditorPane,
		NodeInspectorEditorPane.ID,
		localize('autolua2.nodeInspector.paneName', "AutoLua2 节点检视器")
	),
	[new SyncDescriptor(NodeInspectorEditorInput)]
);
editorPaneRegistry.registerEditorPane(
	EditorPaneDescriptor.create(
		UiDesignerEditorPane,
		UiDesignerEditorPane.ID,
		localize('autolua2.uiDesigner.paneName', "AutoLua2 声明式 UI 预览")
	),
	[new SyncDescriptor(UiDesignerEditorInput)]
);

// 5. Register all native commands & titlebar/editor menus
registerAutoLua2Commands();

// 6. Workbench lifecycle contribution (status bar, save hooks, native DAP registration)
class AutoLua2WorkbenchContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.autoLua2';

	private readonly sbProject = this._register(new MutableDisposable<IStatusbarEntryAccessor>());
	private readonly sbDevice = this._register(new MutableDisposable<IStatusbarEntryAccessor>());
	private readonly sbRun = this._register(new MutableDisposable<IStatusbarEntryAccessor>());
	private readonly sbColor = this._register(new MutableDisposable<IStatusbarEntryAccessor>());
	private readonly sbNodes = this._register(new MutableDisposable<IStatusbarEntryAccessor>());
	private readonly sbUi = this._register(new MutableDisposable<IStatusbarEntryAccessor>());
	private readonly sbBuild = this._register(new MutableDisposable<IStatusbarEntryAccessor>());
	private readonly sbLuaLs = this._register(new MutableDisposable<IStatusbarEntryAccessor>());
	private luaLsInstalled = true;

	constructor(
		@IAutoLua2WorkbenchService private readonly service: IAutoLua2WorkbenchService,
		@IStatusbarService private readonly statusbarService: IStatusbarService,
		@IExtensionService private readonly extensionService: IExtensionService,
		@ITextFileService textFileService: ITextFileService,
		@IDebugService debugService: IDebugService,
	) {
		super();

		this._register(debugService.getAdapterManager().registerDebugAdapterFactory(['autolua2'], new AutoLua2DebugAdapterFactory(service)));
		this._register(debugService.getConfigurationManager().registerDebugConfigurationProvider(new AutoLua2DebugConfigurationProvider(service)));

		this.sbColor.value = this.statusbarService.addEntry({
			name: 'AutoLua2 图色助手',
			text: '$(symbol-color) 图色助手',
			tooltip: '打开 AutoLua2 图色助手',
			ariaLabel: '打开 AutoLua2 图色助手',
			command: 'autolua2.colorAssistant.open',
		}, 'autolua2.status.color', StatusbarAlignment.LEFT, 99);

		this.sbNodes.value = this.statusbarService.addEntry({
			name: 'AutoLua2 节点检视',
			text: '$(list-tree) 节点检视',
			tooltip: '打开 AutoLua2 节点检视器 (UiAutomator)',
			ariaLabel: '打开 AutoLua2 节点检视器',
			command: 'autolua2.nodeInspector.open',
		}, 'autolua2.status.nodes', StatusbarAlignment.LEFT, 98);

		this.sbUi.value = this.statusbarService.addEntry({
			name: 'AutoLua2 声明式 UI 预览',
			text: '$(layout) UI预览',
			tooltip: '打开 AutoLua2 声明式 UI (ui.json) 编辑与预览',
			ariaLabel: '打开声明式 UI 预览',
			command: 'autolua2.uiDesigner.open',
		}, 'autolua2.status.ui', StatusbarAlignment.LEFT, 97.5);

		this.sbBuild.value = this.statusbarService.addEntry({
			name: 'AutoLua2 打包 APK',
			text: '$(package) 打包',
			tooltip: '打开独立 APK 打包面板',
			ariaLabel: '打开独立 APK 打包面板',
			command: 'autolua2.project.buildApk',
		}, 'autolua2.status.build', StatusbarAlignment.LEFT, 97);

		this._register(this.service.onDidChange(() => this.updateStatusBar()));
		this._register(this.extensionService.onDidChangeExtensions(() => void this.refreshLuaLsStatus()));
		void this.extensionService.whenInstalledExtensionsRegistered().then(() => this.refreshLuaLsStatus());
		this.updateStatusBar();

		this._register(textFileService.files.onDidSave(async e => {
			if (e.model.resource.scheme !== 'file') {
				return;
			}
			const filePath = e.model.resource.fsPath;
			const proj = this.service.getProjectForFile(filePath);
			if (!proj) {
				return;
			}
			if (baseNameFsPath(filePath) === 'package.json' && dirNameFsPath(filePath).toLowerCase() === proj.rootPath.toLowerCase()) {
				await this.service.refreshProjects();
				return;
			}
			if (this.service.getAutoReloadUiOnSave()) {
				const uiPrefix = `${joinFsPath(proj.rootPath, 'ui').replace(/\//g, '\\').toLowerCase()}\\`;
				if (filePath.replace(/\//g, '\\').toLowerCase().startsWith(uiPrefix)) {
					for (const dev of this.service.getDevices().filter(d => d.uiDebugConnected)) {
						try {
							await this.service.backend.reloadUi(dev.id, proj.rootPath, filePath);
						} catch (err) {
							this.service.logError(`保存自动重载 UI 失败 [${dev.name}]`, err);
						}
					}
				}
			}
		}));
	}

	private async refreshLuaLsStatus(): Promise<void> {
		try {
			const ext = await this.extensionService.getExtension('sumneko.lua');
			this.luaLsInstalled = Boolean(ext);
		} catch {
			this.luaLsInstalled = true;
		}
		this.updateStatusBar();
	}

	private updateStatusBar(): void {
		const proj = this.service.getActiveProject();
		const dev = this.service.getActiveDevice();
		const busy = Boolean(dev?.connected && isWorkerBusyState(dev.workerState));

		const projEntry = {
			name: 'AutoLua2 活动项目',
			text: `$(folder) ${proj ? proj.name : 'AutoLua2: 未选项目'}`,
			tooltip: proj ? `当前活动项目: ${proj.name} v${proj.version}\n${proj.rootPath}\n点击切换` : '点击选择 AutoLua2 项目',
			ariaLabel: 'AutoLua2 活动项目',
			command: 'autolua2.project.selectActive',
		};
		if (this.sbProject.value) { this.sbProject.value.update(projEntry); }
		else { this.sbProject.value = this.statusbarService.addEntry(projEntry, 'autolua2.status.project', StatusbarAlignment.LEFT, 102); }

		const devIcon = dev?.connected ? '$(vm-running)' : dev?.adbSerial ? '$(device-mobile)' : '$(debug-disconnect)';
		const devEntry = {
			name: 'AutoLua2 活动设备',
			text: `${devIcon} ${dev ? dev.name : '无设备'}`,
			tooltip: dev ? `当前活动设备: ${dev.name}\n状态: ${dev.connected ? formatAleState(dev.workerState) : dev.adbSerial ? 'ADB 就绪' : '未连接'}\n点击切换` : '点击选择或添加设备',
			ariaLabel: 'AutoLua2 活动设备',
			command: 'autolua2.device.selectActive',
		};
		if (this.sbDevice.value) { this.sbDevice.value.update(devEntry); }
		else { this.sbDevice.value = this.statusbarService.addEntry(devEntry, 'autolua2.status.device', StatusbarAlignment.LEFT, 101); }

		const runEntry = busy
			? {
				name: 'AutoLua2 停止脚本',
				text: '$(debug-stop) 停止',
				tooltip: `停止 [${dev?.name}] 上正在运行的脚本`,
				ariaLabel: '停止脚本',
				command: 'autolua2.script.stop',
				kind: 'warning' as const,
			}
			: {
				name: 'AutoLua2 运行项目',
				text: '$(play) 运行',
				tooltip: proj ? `在 [${dev?.name ?? '活动设备'}] 上运行 ${proj.name}` : '运行当前 AutoLua2 项目',
				ariaLabel: '运行项目',
				command: 'autolua2.script.runProject',
			};
		if (this.sbRun.value) { this.sbRun.value.update(runEntry); }
		else { this.sbRun.value = this.statusbarService.addEntry(runEntry, 'autolua2.status.run', StatusbarAlignment.LEFT, 100); }

		if (proj && !this.luaLsInstalled) {
			const luaEntry = {
				name: '安装 LuaLS 语言服务',
				text: '$(warning) 安装 LuaLS',
				tooltip: '未检测到 sumneko.lua 扩展，点击搜索安装以启用 AutoLua2 API 补全与跳转',
				ariaLabel: '安装 LuaLS',
				command: 'autolua2.extensions.installLuaLS',
				kind: 'warning' as const,
			};
			if (this.sbLuaLs.value) { this.sbLuaLs.value.update(luaEntry); }
			else { this.sbLuaLs.value = this.statusbarService.addEntry(luaEntry, 'autolua2.status.luals', StatusbarAlignment.LEFT, 96); }
		} else {
			this.sbLuaLs.clear();
		}
	}
}

registerWorkbenchContribution2(AutoLua2WorkbenchContribution.ID, AutoLua2WorkbenchContribution, WorkbenchPhase.AfterRestored);
