/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/autoLua2.css';
import { $, addDisposableListener, append, clearNode } from '../../../../base/browser/dom.js';
import { Action, IAction, Separator } from '../../../../base/common/actions.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { DEFAULT_DEBUG_PORT, IAutoLua2DirEntry } from '../../../../platform/autolua2/common/autolua2.js';
import { AleState, AutoLuaProject, ManagedDevice, formatAleState } from '../../../../platform/autolua2/common/autolua2TypesModel.js';
import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import { IViewDescriptorService } from '../../../common/views.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { IWorkbenchLayoutService } from '../../../services/layout/browser/layoutService.js';
import { IAl2DisposableSink } from './autoLua2DomHelpers.js';
import { IAutoLua2WorkbenchService, isWorkerBusyState, toFileUri } from './autoLua2Service.js';

export const AUTOLUA2_VIEWLET_ID = 'workbench.view.autolua2';
export const AUTOLUA2_CONTROL_VIEW_ID = 'autolua2.control';
export const AUTOLUA2_PROJECTS_VIEW_ID = 'autolua2.projects';
export const AUTOLUA2_DEVICES_VIEW_ID = 'autolua2.devices';

export const autoLua2ViewIcon = registerIcon('autolua2-view-icon', Codicon.hubot, localize('autoLua2ViewIcon', "AutoLua2 Studio activity bar icon."));

export class AutoLua2ViewPaneContainer extends ViewPaneContainer {
	constructor(
		@IWorkbenchLayoutService layoutService: IWorkbenchLayoutService,
		@ITelemetryService telemetryService: ITelemetryService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IConfigurationService configurationService: IConfigurationService,
		@IExtensionService extensionService: IExtensionService,
		@IWorkspaceContextService contextService: IWorkspaceContextService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@ILogService logService: ILogService,
	) {
		super(
			AUTOLUA2_VIEWLET_ID,
			{ mergeViewWithContainerWhenSingleView: true },
			instantiationService,
			configurationService,
			layoutService,
			contextMenuService,
			telemetryService,
			extensionService,
			themeService,
			storageService,
			contextService,
			viewDescriptorService,
			logService
		);
	}
}

function makeIconBtn(disposables: IAl2DisposableSink, iconClass: string, title: string, onClick: (e: MouseEvent) => void, extraClass = ''): HTMLButtonElement {
	const btn = $('button.al2-btn.icon' + extraClass, { title }) as HTMLButtonElement;
	append(btn, $(`span.codicon.codicon-${iconClass}`));
	disposables.add(addDisposableListener(btn, 'click', (e: MouseEvent) => {
		e.stopPropagation();
		onClick(e);
	}));
	return btn;
}

function makeActionBtn(disposables: IAl2DisposableSink, label: string, iconClass: string, onClick: () => void, cls = ''): HTMLButtonElement {
	const btn = $('button.al2-btn' + cls) as HTMLButtonElement;
	append(btn, $(`span.codicon.codicon-${iconClass}`));
	const span = append(btn, $('span'));
	span.textContent = label;
	disposables.add(addDisposableListener(btn, 'click', onClick));
	return btn;
}

export class AutoLua2ControlViewPane extends ViewPane {

	private bodyEl: HTMLElement | undefined;
	private readonly contentDisposables = this._register(new DisposableStore());

	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IAutoLua2WorkbenchService private readonly service: IAutoLua2WorkbenchService,
		@ICommandService private readonly commandService: ICommandService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		this._register(this.service.onDidChange(() => this.renderContent()));
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		this.bodyEl = append(container, $('.al2-pane'));
		this.renderContent();
	}

	private exec(cmd: string, ...args: unknown[]): void {
		void this.commandService.executeCommand(cmd, ...args);
	}

	private renderContent(): void {
		if (!this.bodyEl) {
			return;
		}
		this.contentDisposables.clear();
		clearNode(this.bodyEl);
		const proj = this.service.getActiveProject();
		const dev = this.service.getActiveDevice();
		const connectedCount = this.service.getConnectedDevices().length;
		const busy = Boolean(dev?.connected && isWorkerBusyState(dev.workerState));
		const paused = Boolean(dev?.connected && dev.workerState === AleState.Paused);

		const statusCard = append(this.bodyEl, $('.al2-card'));
		const kvProj = append(statusCard, $('.al2-kv', { title: '点击切换活动项目' }));
		append(kvProj, $('span.al2-kv-label')).textContent = '活动项目';
		append(kvProj, $('span.al2-kv-val')).textContent = proj ? `${proj.name} v${proj.version}` : '点击选择 / 新建';
		this.contentDisposables.add(addDisposableListener(kvProj, 'click', () => this.exec('autolua2.project.selectActive')));

		const kvDev = append(statusCard, $('.al2-kv', { title: '点击切换活动设备' }));
		append(kvDev, $('span.al2-kv-label')).textContent = '活动设备';
		const devVal = append(kvDev, $('span.al2-kv-val'));
		const dot = append(devVal, $('span.al2-state-dot'));
		if (dev?.connected) {
			dot.classList.add(busy ? 'running' : 'online');
		} else if (dev?.adbSerial) {
			dot.classList.add('adb');
		}
		const devText = append(devVal, $('span'));
		devText.textContent = dev ? dev.name : '点击选择 / 添加';
		this.contentDisposables.add(addDisposableListener(kvDev, 'click', () => this.exec('autolua2.device.selectActive')));

		const kvState = append(statusCard, $('.al2-kv'));
		append(kvState, $('span.al2-kv-label')).textContent = '引擎状态';
		append(kvState, $('span.al2-kv-val')).textContent = dev?.connected
			? formatAleState(dev.workerState)
			: `已连接 ${connectedCount} 台`;

		const runGrid = append(this.bodyEl, $('.al2-btn-grid'));
		if (busy) {
			append(runGrid, makeActionBtn(this.contentDisposables, '停止脚本', 'debug-stop', () => this.exec('autolua2.script.stop'), '.primary.full'));
			append(runGrid, makeActionBtn(this.contentDisposables, paused ? '恢复脚本' : '暂停脚本', paused ? 'debug-continue' : 'debug-pause', () => this.exec(paused ? 'autolua2.script.resume' : 'autolua2.script.pause'), '.full'));
		} else {
			append(runGrid, makeActionBtn(this.contentDisposables, '运行项目', 'play', () => this.exec('autolua2.script.runProject'), '.primary'));
			append(runGrid, makeActionBtn(this.contentDisposables, '断点调试', 'debug-alt', () => this.exec('autolua2.script.debugProject'), '.primary'));
		}
		append(runGrid, makeActionBtn(this.contentDisposables, '图色助手', 'symbol-color', () => this.exec('autolua2.colorAssistant.open')));
		append(runGrid, makeActionBtn(this.contentDisposables, 'OCR 测试', 'search', () => this.exec('autolua2.colorAssistant.openOcr')));
		append(runGrid, makeActionBtn(this.contentDisposables, '节点检视', 'list-tree', () => this.exec('autolua2.nodeInspector.open')));
		append(runGrid, makeActionBtn(this.contentDisposables, '打包独立 APK', 'package', () => this.exec('autolua2.project.buildApk')));
		append(runGrid, makeActionBtn(this.contentDisposables, '热推独立 App', 'cloud-upload', () => this.exec('autolua2.script.deploy')));
		append(runGrid, makeActionBtn(this.contentDisposables, '查看输出日志', 'output', () => this.exec('autolua2.logs.show')));
	}
}

export class AutoLua2ProjectsViewPane extends ViewPane {

	private bodyEl: HTMLElement | undefined;
	private readonly expandedDirs = new Set<string>();
	private readonly dirCache = new Map<string, IAutoLua2DirEntry[]>();
	private readonly contentDisposables = this._register(new DisposableStore());

	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IAutoLua2WorkbenchService private readonly service: IAutoLua2WorkbenchService,
		@ICommandService private readonly commandService: ICommandService,
		@IEditorService private readonly editorService: IEditorService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		this._register(this.service.onDidChangeProjects(() => {
			this.dirCache.clear();
			this.renderContent();
		}));
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		this.bodyEl = append(container, $('.al2-pane'));
		this.renderContent();
	}

	private async toggleDir(dirPath: string): Promise<void> {
		if (this.expandedDirs.has(dirPath)) {
			this.expandedDirs.delete(dirPath);
			this.renderContent();
			return;
		}
		this.expandedDirs.add(dirPath);
		try {
			const entries = await this.service.backend.readDirectory(dirPath);
			this.dirCache.set(dirPath, entries);
		} catch (err) {
			this.expandedDirs.delete(dirPath);
			this.service.logError(`读取目录失败 [${dirPath}]`, err);
		}
		this.renderContent();
	}

	private showProjectMenu(e: MouseEvent, proj: AutoLuaProject): void {
		e.preventDefault();
		const run = (cmd: string) => () => this.commandService.executeCommand(cmd, proj);
		const actions: IAction[] = [
			new Action('setActive', '设为活动项目', undefined, true, run('autolua2.project.setActive')),
			new Action('buildApk', '打包独立 APK (Standalone)', undefined, true, run('autolua2.project.buildApk')),
			new Action('deploy', '热推到独立 App (ADB)', undefined, true, run('autolua2.script.deploy')),
			new Action('runBatch', '批量运行 (已连接设备)', undefined, true, run('autolua2.script.runBatch')),
			new Action('deployBatch', '批量热推 (多台 ADB 设备)', undefined, true, run('autolua2.script.deployBatch')),
			new Separator(),
			new Action('validate', '校验项目结构', undefined, true, run('autolua2.project.validate')),
			new Action('exportZip', '导出项目 ZIP 包', undefined, true, run('autolua2.project.exportZip')),
			new Separator(),
			new Action('editMeta', '编辑项目信息 (package.json)', undefined, true, run('autolua2.project.editMeta')),
			new Action('bump', '递增修订版本号', undefined, true, run('autolua2.project.bumpVersion')),
			new Action('types', '生成/更新 Lua API 类型提示', undefined, true, run('autolua2.project.installTypes')),
			new Action('newFile', '新建 Lua 脚本/模块', undefined, true, run('autolua2.project.newFile')),
			new Separator(),
			new Action('openExplorer', '在侧边栏 Explorer 中显示', undefined, true, run('autolua2.project.openInExplorer')),
			new Action('openWin', '在新窗口打开项目', undefined, true, run('autolua2.project.openInNewWindow')),
			new Action('reveal', '在系统文件夹中显示', undefined, true, run('autolua2.project.revealInExplorer')),
		];
		if (proj.source === 'external') {
			actions.push(new Separator(), new Action('remove', '从列表移除项目', undefined, true, run('autolua2.project.removeExternal')));
		}
		this.contextMenuService.showContextMenu({
			getAnchor: () => ({ x: e.clientX, y: e.clientY }),
			getActions: () => actions,
		});
	}

	private renderEntries(parent: HTMLElement, dirPath: string): void {
		const entries = this.dirCache.get(dirPath);
		if (!entries) {
			return;
		}
		const box = append(parent, $('.al2-tree-children'));
		for (const entry of entries) {
			const row = append(box, $('.al2-tree-row', { title: entry.fullPath }));
			const isOpen = entry.isDir && this.expandedDirs.has(entry.fullPath);
			append(row, $(`span.codicon.codicon-${entry.isDir ? (isOpen ? 'chevron-down' : 'chevron-right') : 'file-code'}`));
			append(row, $('span.al2-tree-label')).textContent = entry.name;
			this.contentDisposables.add(addDisposableListener(row, 'click', () => {
				if (entry.isDir) {
					void this.toggleDir(entry.fullPath);
				} else {
					void this.editorService.openEditor({ resource: toFileUri(entry.fullPath) });
				}
			}));
			this.contentDisposables.add(addDisposableListener(row, 'contextmenu', (e: MouseEvent) => {
				e.preventDefault();
				this.contextMenuService.showContextMenu({
					getAnchor: () => ({ x: e.clientX, y: e.clientY }),
					getActions: () => [
						new Action('revealFile', '在资源管理器中显示', undefined, true, () => this.commandService.executeCommand('revealFileInOS', toFileUri(entry.fullPath))),
					],
				});
			}));
			if (isOpen) {
				this.renderEntries(box, entry.fullPath);
			}
		}
	}

	private renderContent(): void {
		if (!this.bodyEl) {
			return;
		}
		this.contentDisposables.clear();
		clearNode(this.bodyEl);
		const projects = this.service.getProjects();
		const activeId = this.service.getActiveProject()?.id;

		if (projects.length === 0) {
			const empty = append(this.bodyEl, $('.al2-empty'));
			append(empty, $('div')).textContent = '尚未发现 AutoLua2 项目（需包含 package.json 与 src/main.lua）';
			append(empty, makeActionBtn(this.contentDisposables, '新建 AutoLua2 项目', 'new-folder', () => void this.commandService.executeCommand('autolua2.project.create'), '.primary'));
			append(empty, makeActionBtn(this.contentDisposables, '添加已有项目目录', 'folder-opened', () => void this.commandService.executeCommand('autolua2.project.addExternal')));
			return;
		}

		for (const proj of projects) {
			const isActive = proj.id === activeId;
			const isOpen = this.expandedDirs.has(proj.rootPath);
			const row = append(this.bodyEl, $('.al2-tree-row' + (isActive ? '.active-item' : ''), { title: `${proj.name} v${proj.version}\n${proj.rootPath}` }));
			append(row, $(`span.codicon.codicon-${isOpen ? 'chevron-down' : 'chevron-right'}`));
			append(row, $(`span.codicon.codicon-${isActive ? 'folder-active' : 'folder'}`));
			append(row, $('span.al2-tree-label')).textContent = proj.name;
			append(row, $('span.al2-tree-desc')).textContent = `v${proj.version}${isActive ? ' · 活动' : ''}`;
			const acts = append(row, $('.al2-row-actions'));
			if (!isActive) {
				append(acts, makeIconBtn(this.contentDisposables, 'check', '设为活动项目', () => void this.commandService.executeCommand('autolua2.project.setActive', proj)));
			}
			append(acts, makeIconBtn(this.contentDisposables, 'cloud-upload', '热推到独立 App (ADB)', () => void this.commandService.executeCommand('autolua2.script.deploy', proj)));
			append(acts, makeIconBtn(this.contentDisposables, 'ellipsis', '更多操作', e => this.showProjectMenu(e, proj)));

			this.contentDisposables.add(addDisposableListener(row, 'click', () => void this.toggleDir(proj.rootPath)));
			this.contentDisposables.add(addDisposableListener(row, 'contextmenu', (e: MouseEvent) => this.showProjectMenu(e, proj)));

			if (isOpen) {
				if (!this.dirCache.has(proj.rootPath)) {
					void this.service.backend.readDirectory(proj.rootPath).then(list => {
						this.dirCache.set(proj.rootPath, list);
						this.renderContent();
					}, err => this.service.logError(`读取项目目录失败 [${proj.name}]`, err));
				} else {
					this.renderEntries(this.bodyEl, proj.rootPath);
				}
			}
		}
	}
}

export class AutoLua2DevicesViewPane extends ViewPane {

	private bodyEl: HTMLElement | undefined;
	private readonly expandedIds = new Set<string>();
	private readonly contentDisposables = this._register(new DisposableStore());

	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IAutoLua2WorkbenchService private readonly service: IAutoLua2WorkbenchService,
		@ICommandService private readonly commandService: ICommandService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		this._register(this.service.onDidChange(() => this.renderContent()));
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		this.bodyEl = append(container, $('.al2-pane'));
		this.renderContent();
	}

	private showDeviceMenu(e: MouseEvent, dev: ManagedDevice): void {
		e.preventDefault();
		const run = (cmd: string) => () => this.commandService.executeCommand(cmd, dev);
		const actions: IAction[] = [
			new Action('setActive', '设为活动设备', undefined, true, run('autolua2.device.setActive')),
		];
		if (dev.connected) {
			actions.push(new Action('disconnect', '断开调试连接', undefined, true, run('autolua2.device.disconnect')));
		} else {
			if (dev.adbSerial) {
				actions.push(new Action('adbFwd', '通过 ADB 转发连接（自动安装 Agent）', undefined, true, run('autolua2.device.adbForwardConnect')));
			}
			actions.push(new Action('connect', '直连 TCP 调试服务', undefined, true, run('autolua2.device.connect')));
		}
		actions.push(
			new Separator(),
			new Action('uiDbg', dev.uiDebugConnected ? '断开 UI 热重载调试' : '连接 UI 热重载调试', undefined, true, run('autolua2.device.connectUiDebug')),
			new Action('uiReload', '推送并热重载 UI 界面', undefined, true, run('autolua2.device.reloadUi')),
			new Separator(),
			new Action('capture', '截图并打开图色助手', undefined, true, run('autolua2.colorAssistant.captureAndOpen')),
			new Action('nodes', '抓取并打开节点检视器', undefined, true, run('autolua2.nodeInspector.captureAndOpen')),
			new Action('deploy', '热推到独立 App (ADB)', undefined, true, run('autolua2.script.deploy')),
			new Action('info', '查看设备详细信息', undefined, true, run('autolua2.device.info')),
		);
		if (dev.adbSerial) {
			actions.push(
				new Separator(),
				new Action('logcat', '开启/停止 Logcat 日志', undefined, true, run('autolua2.device.toggleLogcat')),
				new Action('launch', '启动 AutoLua2 Agent / 独立应用', undefined, true, run('autolua2.device.launchApp')),
				new Action('perms', '授予悬浮窗与通知权限', undefined, true, run('autolua2.device.grantPermissions')),
				new Action('apk', '安装 APK 到设备', undefined, true, run('autolua2.device.installApk')),
				new Action('remotes', '查看已部署项目 (ADB)', undefined, true, run('autolua2.device.listRemoteProjects')),
				new Action('pullCfg', '拉取 res/config.json', undefined, true, run('autolua2.device.pullConfig')),
			);
		}
		if (dev.origin === 'saved') {
			actions.push(
				new Separator(),
				new Action('edit', '编辑设备配置', undefined, true, run('autolua2.device.edit')),
				new Action('remove', '删除已保存设备', undefined, true, run('autolua2.device.remove')),
			);
		}
		this.contextMenuService.showContextMenu({
			getAnchor: () => ({ x: e.clientX, y: e.clientY }),
			getActions: () => actions,
		});
	}

	private addDetail(parent: HTMLElement, label: string, value: string): void {
		const r = append(parent, $('.al2-detail-row'));
		append(r, $('span')).textContent = label;
		append(r, $('span.al2-mono')).textContent = value;
	}

	private renderContent(): void {
		if (!this.bodyEl) {
			return;
		}
		this.contentDisposables.clear();
		clearNode(this.bodyEl);
		const devices = this.service.getDevices();
		const activeId = this.service.getActiveDevice()?.id;

		if (devices.length === 0) {
			const empty = append(this.bodyEl, $('.al2-empty'));
			append(empty, $('div')).textContent = `尚未发现设备。请启动模拟器/连接 USB，或在手机 AutoLua2 Agent 中开启调试服务（默认 ${DEFAULT_DEBUG_PORT}）。`;
			append(empty, makeActionBtn(this.contentDisposables, '添加 TCP / 无线 ADB 设备', 'add', () => void this.commandService.executeCommand('autolua2.device.add'), '.primary'));
			append(empty, makeActionBtn(this.contentDisposables, '扫描局域网设备 (UDP)', 'radio-tower', () => void this.commandService.executeCommand('autolua2.device.discover')));
			append(empty, makeActionBtn(this.contentDisposables, '刷新 ADB 设备', 'refresh', () => void this.commandService.executeCommand('autolua2.device.refresh')));
			return;
		}

		for (const dev of devices) {
			const isActive = dev.id === activeId;
			const isOpen = this.expandedIds.has(dev.id);
			const busy = dev.connected && isWorkerBusyState(dev.workerState);
			const row = append(this.bodyEl, $('.al2-tree-row' + (isActive ? '.active-item' : ''), { title: dev.name }));
			append(row, $(`span.codicon.codicon-${isOpen ? 'chevron-down' : 'chevron-right'}`));
			const dot = append(row, $('span.al2-state-dot'));
			if (dev.connected) {
				dot.classList.add(busy ? 'running' : 'online');
			} else if (dev.origin === 'adb') {
				dot.classList.add('adb');
			} else if (dev.origin === 'discovered') {
				dot.classList.add('lan');
			}
			append(row, $('span.al2-tree-label')).textContent = dev.name;
			const tag = dev.connected ? (busy ? '运行中' : '已连接') : dev.origin === 'adb' ? (dev.adbInfo?.state === 'device' ? 'ADB' : dev.adbInfo?.state ?? 'ADB') : dev.origin === 'discovered' ? 'LAN' : '离线';
			append(row, $('span.al2-tree-desc')).textContent = `${tag}${dev.uiDebugConnected ? ' · UI' : ''}${isActive ? ' · 活动' : ''}`;

			const acts = append(row, $('.al2-row-actions'));
			if (dev.connected) {
				append(acts, makeIconBtn(this.contentDisposables, 'debug-disconnect', '断开连接', () => void this.commandService.executeCommand('autolua2.device.disconnect', dev)));
			} else if (dev.origin === 'adb') {
				append(acts, makeIconBtn(this.contentDisposables, 'link', '连接设备（未安装时自动安装 AutoLua2 Agent 并连接）', () => void this.commandService.executeCommand('autolua2.device.adbForwardConnect', dev)));
			} else {
				append(acts, makeIconBtn(this.contentDisposables, 'plug', '连接调试服务', () => void this.commandService.executeCommand('autolua2.device.connect', dev)));
			}
			append(acts, makeIconBtn(this.contentDisposables, 'device-camera', '截图取色', () => void this.commandService.executeCommand('autolua2.colorAssistant.captureAndOpen', dev)));
			append(acts, makeIconBtn(this.contentDisposables, 'ellipsis', '更多操作', e => this.showDeviceMenu(e, dev)));

			this.contentDisposables.add(addDisposableListener(row, 'click', () => {
				if (this.expandedIds.has(dev.id)) {
					this.expandedIds.delete(dev.id);
				} else {
					this.expandedIds.add(dev.id);
				}
				this.renderContent();
			}));
			this.contentDisposables.add(addDisposableListener(row, 'contextmenu', (e: MouseEvent) => this.showDeviceMenu(e, dev)));

			if (isOpen) {
				const box = append(this.bodyEl, $('.al2-tree-children'));
				this.addDetail(box, '调试地址', dev.forwardedLocalPort ? `127.0.0.1:${dev.forwardedLocalPort} → :${dev.port}` : dev.host ? `${dev.host}:${dev.port}` : '需 ADB 转发');
				if (dev.adbSerial) {
					this.addDetail(box, 'ADB', dev.adbSerial);
				}
				if (dev.adbInfo?.androidVersion) {
					this.addDetail(box, 'Android', `${dev.adbInfo.androidVersion} (API ${dev.adbInfo.sdkInt ?? '?'})`);
				}
				if (dev.adbInfo?.resolution) {
					this.addDetail(box, '分辨率', dev.adbInfo.resolution);
				}
				if (dev.adbInfo?.hasRoot !== undefined) {
					this.addDetail(box, 'Root', dev.adbInfo.hasRoot ? '可用' : '未检测到');
				}
				if (dev.adbInfo?.autoluaPackages?.length) {
					this.addDetail(box, '已安装包', dev.adbInfo.autoluaPackages.join(', '));
				}
				this.addDetail(box, '状态', formatAleState(dev.workerState));
			}
		}
	}
}
