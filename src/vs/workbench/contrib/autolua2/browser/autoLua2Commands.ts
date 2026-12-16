/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { isWindows } from '../../../../base/common/platform.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { isCodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { localize2 } from '../../../../nls.js';
import { Action2, IAction2Options, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { IDialogService, IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IInstantiationService, ServiceIdentifier, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IProgressService, ProgressLocation } from '../../../../platform/progress/common/progress.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { FULL_APP_PACKAGE, STANDALONE_PKG_PREFIX } from '../../../../platform/autolua2/common/autolua2.js';
import {
	AutoLuaProject,
	ManagedDevice,
	ProjectTemplateKind,
	formatAleState,
} from '../../../../platform/autolua2/common/autolua2TypesModel.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { IDebugService } from '../../debug/common/debug.js';
import { ITerminalService } from '../../terminal/browser/terminal.js';
import {
	AUTOLUA2_WORKER_PAUSED,
	AUTOLUA2_WORKER_RUNNING,
	IAutoLua2WorkbenchService,
	baseNameFsPath,
	dirNameFsPath,
	isWorkerBusyState,
	joinFsPath,
	toFileUri,
} from './autoLua2Service.js';
import {
	AUTOLUA2_CONTROL_VIEW_ID,
	AUTOLUA2_DEVICES_VIEW_ID,
	AUTOLUA2_PROJECTS_VIEW_ID,
} from './autoLua2Views.js';

const CATEGORY = localize2('autolua2.category', "AutoLua2");

function quoteCmdArg(value: string): string {
	if (/[\s"&|<>^%]/.test(value)) {
		return `"${value.replace(/"/g, '""')}"`;
	}
	return value;
}

function quotePosixArg(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function waitForWorkerIdle(service: IAutoLua2WorkbenchService, deviceId: string, timeoutMs = 3000): Promise<void> {
	const cur = service.getDeviceById(deviceId);
	if (!cur || !isWorkerBusyState(cur.workerState)) {
		return;
	}
	await new Promise<void>(resolve => {
		let done = false;
		const finish = () => {
			if (done) { return; }
			done = true;
			clearTimeout(timer);
			sub.dispose();
			resolve();
		};
		const timer = setTimeout(finish, timeoutMs);
		const sub = service.onDidWorkerStateChange(ev => {
			if (ev.deviceId === deviceId && !isWorkerBusyState(ev.state)) {
				finish();
			}
		});
	});
}

function isProjectArg(arg: unknown): arg is AutoLuaProject {
	return Boolean(arg && typeof arg === 'object' && 'rootPath' in arg && 'packageJson' in arg);
}

function isDeviceArg(arg: unknown): arg is ManagedDevice {
	return Boolean(arg && typeof arg === 'object' && 'id' in arg && 'origin' in arg);
}

function reg(
	id: string,
	title: string,
	handler: (accessor: ServicesAccessor, ...args: unknown[]) => unknown,
	opts?: { icon?: ThemeIcon; menu?: IAction2Options['menu'] }
): void {
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id,
				title: { value: title, original: title },
				category: CATEGORY,
				f1: true,
				icon: opts?.icon,
				menu: opts?.menu,
			});
		}

		override async run(accessor: ServicesAccessor, ...args: unknown[]): Promise<void> {
			const instantiationService = accessor.get(IInstantiationService);
			const service = accessor.get(IAutoLua2WorkbenchService);
			const notify = accessor.get(INotificationService);
			// VS Code invalidates the original ServicesAccessor after the first await;
			// resolve lazily through the workbench IInstantiationService so async handlers stay valid.
			const safeAccessor: ServicesAccessor = {
				get: <T>(serviceId: ServiceIdentifier<T>) => instantiationService.invokeFunction(a => a.get(serviceId)),
			};
			try {
				await handler(safeAccessor, ...args);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				service.logError(`命令 ${id} 执行失败`, err);
				notify.error(`AutoLua2: ${msg}`);
			}
		}
	});
}

async function pickProject(accessor: ServicesAccessor, arg?: unknown): Promise<AutoLuaProject | undefined> {
	const service = accessor.get(IAutoLua2WorkbenchService);
	if (isProjectArg(arg)) {
		return arg;
	}
	const active = service.getActiveProject();
	if (active) {
		return active;
	}
	const all = service.getProjects();
	if (all.length === 0) {
		const dialog = accessor.get(IDialogService);
		const cmd = accessor.get(ICommandService);
		const res = await dialog.prompt<string>({
			message: '当前没有 AutoLua2 项目',
			detail: '请先新建项目或添加已有项目目录。',
			buttons: [
				{ label: '新建项目', run: () => 'create' },
				{ label: '添加已有目录', run: () => 'add' },
			],
			cancelButton: true,
		});
		if (res.result === 'create') {
			await cmd.executeCommand('autolua2.project.create');
		} else if (res.result === 'add') {
			await cmd.executeCommand('autolua2.project.addExternal');
		}
		return service.getActiveProject();
	}
	const qp = accessor.get(IQuickInputService);
	const picked = await qp.pick(
		all.map(p => ({ label: p.name, description: `v${p.version}`, detail: p.rootPath, project: p })),
		{ placeHolder: '选择目标 AutoLua2 项目' }
	);
	return picked?.project;
}

async function pickDevice(accessor: ServicesAccessor, arg?: unknown): Promise<ManagedDevice | undefined> {
	const service = accessor.get(IAutoLua2WorkbenchService);
	if (isDeviceArg(arg)) {
		return service.getDeviceById(arg.id) ?? arg;
	}
	const active = service.getActiveDevice();
	if (active) {
		return active;
	}
	const all = service.getDevices();
	if (all.length === 0) {
		const dialog = accessor.get(IDialogService);
		const cmd = accessor.get(ICommandService);
		const res = await dialog.prompt<string>({
			message: '当前没有可用设备',
			buttons: [
				{ label: '添加设备', run: () => 'add' },
				{ label: '刷新 ADB', run: () => 'adb' },
				{ label: '扫描局域网', run: () => 'lan' },
			],
			cancelButton: true,
		});
		if (res.result === 'add') {
			await cmd.executeCommand('autolua2.device.add');
		} else if (res.result === 'adb') {
			await service.refreshAdb();
		} else if (res.result === 'lan') {
			await service.discoverLan();
		}
		return service.getActiveDevice();
	}
	const qp = accessor.get(IQuickInputService);
	const picked = await qp.pick(
		all.map(d => ({
			label: d.name,
			description: d.connected ? '已连接' : d.adbSerial ? 'ADB 就绪' : '未连接',
			detail: d.host ? `${d.host}:${d.port}` : d.adbSerial ?? '',
			device: d,
		})),
		{ placeHolder: '选择目标设备' }
	);
	return picked?.device;
}

async function pickTargetPackage(accessor: ServicesAccessor, dev: ManagedDevice): Promise<string | undefined> {
	const service = accessor.get(IAutoLua2WorkbenchService);
	const qp = accessor.get(IQuickInputService);
	const installed = dev.adbInfo?.autoluaPackages ?? (await service.backend.inspectAdbDevice(dev.adbSerial!)).autoluaPackages ?? [];
	if (installed.length === 0) {
		throw new Error('设备上未检测到已安装的 AutoLua2 或独立版 APK (com.autolua.*)。');
	}
	if (installed.length === 1) {
		return installed[0];
	}
	const picked = await qp.pick(
		installed.map(pkg => ({ label: pkg, description: pkg === FULL_APP_PACKAGE ? '完整版 App' : '独立版 Standalone App' })),
		{ placeHolder: '选择目标应用包名' }
	);
	return picked?.label;
}

function isAuthFailureError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return msg.includes('调试认证失败');
}

function sleepCancellable(ms: number, token: CancellationToken): Promise<boolean> {
	if (token.isCancellationRequested) {
		return Promise.resolve(false);
	}
	return new Promise<boolean>(resolve => {
		const timer = setTimeout(() => {
			sub.dispose();
			resolve(!token.isCancellationRequested);
		}, ms);
		const sub = token.onCancellationRequested(() => {
			clearTimeout(timer);
			sub.dispose();
			resolve(false);
		});
	});
}

async function connectDeviceWithAutoSetup(
	accessor: ServicesAccessor,
	dev: ManagedDevice,
	opts: { useAdbForward: boolean }
): Promise<{ device: ManagedDevice; installedNow: boolean; missingOverlay: boolean } | undefined> {
	const service = accessor.get(IAutoLua2WorkbenchService);
	const progressService = accessor.get(IProgressService);
	const fileDialog = accessor.get(IFileDialogService);

	const cts = new CancellationTokenSource();
	const token = cts.token;
	try {
		return await progressService.withProgress(
			{ location: ProgressLocation.Notification, title: `正在连接 ${dev.name}`, cancellable: true },
			async progress => {
			if (!dev.adbSerial) {
				progress.report({ message: '正在连接 TCP 调试服务...' });
				const connected = await service.backend.connectDevice(dev.id, { useAdbForward: false });
				return { device: connected, installedNow: false, missingOverlay: false };
			}

			const serial = dev.adbSerial;
			progress.report({ message: '检查 ADB 设备状态...' });
			const adbState = await service.backend.getAdbDeviceState(serial);
			if (token.isCancellationRequested) { return undefined; }
			if (adbState === 'unauthorized') {
				throw new Error('ADB 设备未授权，请在模拟器/手机上点击允许 USB 调试后重试。');
			}
			if (adbState !== 'device') {
				throw new Error(`ADB 设备当前不可用 (${adbState})，请确认模拟器已启动完成并刷新设备列表。`);
			}

			progress.report({ message: '检查 AutoLua2 安装状态...' });
			const installed = await service.backend.isPackageInstalled(serial, FULL_APP_PACKAGE);
			if (token.isCancellationRequested) { return undefined; }

			let installedNow = false;
			if (!installed) {
				let apkPath = await service.backend.resolveFullApkPath(service.getActiveProject()?.rootPath);
				if (!apkPath) {
					progress.report({ message: '未找到本地 APK，请手动选择安装包...' });
					const picked = await fileDialog.showOpenDialog({
						filters: [{ name: 'Android APK', extensions: ['apk'] }],
						openLabel: '安装并连接',
					});
					if (!picked?.[0] || token.isCancellationRequested) {
						return undefined;
					}
					apkPath = picked[0].fsPath;
				}
				const apkName = baseNameFsPath(apkPath);
				progress.report({ message: `未检测到 AutoLua2，正在自动安装 ${apkName}...` });
				service.logInfo(`[${dev.name}] 未检测到 ${FULL_APP_PACKAGE}，开始自动安装: ${apkPath}`);
				const out = await service.backend.installApk(serial, apkPath);
				service.logInfo(`[${dev.name}] 自动安装完成: ${out}`);
				installedNow = true;
				await service.backend.inspectAdbDevice(serial).catch(() => undefined);
				if (token.isCancellationRequested) { return undefined; }
			} else {
				progress.report({ message: '正在尝试连接调试服务...' });
				try {
					const connected = await service.backend.connectDevice(dev.id, {
						useAdbForward: opts.useAdbForward,
						timeoutMs: 2500,
						quiet: true,
					});
					const hasOverlay = await service.backend.hasOverlayPermission(serial, FULL_APP_PACKAGE).catch(() => true);
					return { device: connected, installedNow: false, missingOverlay: !hasOverlay };
				} catch (err) {
					if (isAuthFailureError(err)) {
						throw err;
					}
				}
			}

			if (token.isCancellationRequested) { return undefined; }
			progress.report({ message: '正在启动 AutoLua2 并拉起调试服务...' });
			service.logInfo(`[${dev.name}] 正在启动 ${FULL_APP_PACKAGE} (AUTO_START_DEBUG)...`);
			await service.backend.launchApp(serial, FULL_APP_PACKAGE, false, true);

			const timeoutMs = 45000;
			const deadline = Date.now() + timeoutMs;
			if (!(await sleepCancellable(1500, token))) { return undefined; }

			while (Date.now() < deadline) {
				if (token.isCancellationRequested) { return undefined; }
				const remainSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
				progress.report({ message: `等待调试服务就绪 (${remainSec}s)，如模拟器弹出 Root 授权请点击「允许」...` });
				try {
					const connected = await service.backend.connectDevice(dev.id, {
						useAdbForward: opts.useAdbForward,
						timeoutMs: 2500,
						quiet: true,
					});
					if (token.isCancellationRequested) {
						await service.backend.disconnectDevice(dev.id).catch(() => undefined);
						return undefined;
					}
					const hasOverlay = await service.backend.hasOverlayPermission(serial, FULL_APP_PACKAGE).catch(() => true);
					return { device: connected, installedNow, missingOverlay: !hasOverlay };
				} catch (err) {
					if (isAuthFailureError(err)) {
						throw err;
					}
				}
				if (!(await sleepCancellable(1200, token))) { return undefined; }
			}

			const action = installedNow ? '已自动安装并启动' : '已启动';
			throw new Error(`${action} AutoLua2，但等待调试服务超时 (45s)。请在模拟器中点击「允许」Root 授权，并确认「调试」页的「调试开发服务」（端口 ${dev.port}）已开启后重试连接。`);
		},
		() => cts.cancel()
	);
	} finally {
		cts.dispose();
	}
}

function promptMissingOverlay(
	notify: INotificationService,
	service: IAutoLua2WorkbenchService,
	dev: ManagedDevice,
	message: string
): void {
	if (!dev.adbSerial) {
		notify.warn(message);
		return;
	}
	const serial = dev.adbSerial;
	notify.prompt(Severity.Warning, message, [{
		label: '立即通过 ADB 授权',
		run: () => {
			void service.backend.grantPermissions(serial, FULL_APP_PACKAGE).then(notes => {
				service.logInfo(`权限授予 [${FULL_APP_PACKAGE}]: ${notes.join('; ')}`);
				notify.info(`已尝试为 ${dev.name} 授予悬浮窗与通知权限`);
			}, err => {
				notify.error(`授权失败: ${err instanceof Error ? err.message : String(err)}`);
			});
		},
	}]);
}

function notifyConnected(
	notify: INotificationService,
	service: IAutoLua2WorkbenchService,
	dev: ManagedDevice,
	viaAdb: boolean,
	res: { installedNow: boolean; missingOverlay: boolean }
): void {
	const prefix = res.installedNow
		? (viaAdb ? `已自动安装 AutoLua2 并通过 ADB 端口转发连接到: ${dev.name}` : `已自动安装 AutoLua2 并连接到设备: ${dev.name}`)
		: (viaAdb ? `已通过 ADB 端口转发连接到: ${dev.name}` : `已连接到设备: ${dev.name}`);
	if (res.missingOverlay) {
		promptMissingOverlay(
			notify,
			service,
			dev,
			`${prefix}（提示：尚未开启悬浮窗权限，如需显示悬浮控制球请允许「显示在其他应用的上层」）。`
		);
	} else {
		notify.info(prefix);
	}
}

async function deploySingle(
	service: IAutoLua2WorkbenchService,
	proj: AutoLuaProject,
	dev: ManagedDevice,
	method: 'http' | 'adb-full' | 'adb-standalone'
): Promise<void> {
	if (method === 'http') {
		await service.backend.deployViaHttp(dev.id, proj.rootPath, proj.name, proj.version);
	} else if (method === 'adb-full') {
		await service.backend.deployViaAdb(dev.id, proj.rootPath, proj.name, proj.version, 'full', FULL_APP_PACKAGE);
	} else {
		await service.backend.deployViaAdb(dev.id, proj.rootPath, proj.name, proj.version, 'standalone');
	}
}

export function registerAutoLua2Commands(): void {
	const viewProjects = ContextKeyExpr.equals('view', AUTOLUA2_PROJECTS_VIEW_ID);
	const viewDevices = ContextKeyExpr.equals('view', AUTOLUA2_DEVICES_VIEW_ID);
	const viewControl = ContextKeyExpr.equals('view', AUTOLUA2_CONTROL_VIEW_ID);
	const isLua = ContextKeyExpr.equals('editorLangId', 'lua');
	const isRunning = AUTOLUA2_WORKER_RUNNING.isEqualTo(true);
	const isIdle = AUTOLUA2_WORKER_RUNNING.isEqualTo(false);
	const isPaused = AUTOLUA2_WORKER_PAUSED.isEqualTo(true);
	const isNotPaused = AUTOLUA2_WORKER_PAUSED.isEqualTo(false);

	// ==================== Projects ====================
	reg('autolua2.project.refresh', '刷新项目列表', async a => {
		await a.get(IAutoLua2WorkbenchService).refreshProjects();
	}, { icon: Codicon.refresh, menu: [{ id: MenuId.ViewTitle, when: viewProjects, group: 'navigation', order: 3 }] });

	reg('autolua2.project.create', '新建项目', async a => {
		const service = a.get(IAutoLua2WorkbenchService);
		const qp = a.get(IQuickInputService);
		const fileDialog = a.get(IFileDialogService);
		const editorService = a.get(IEditorService);
		const hostService = a.get(IHostService);
		const ws = a.get(IWorkspaceContextService);
		const notify = a.get(INotificationService);

		const tpl = await qp.pick<IQuickPickItem & { template: ProjectTemplateKind }>([
			{ label: 'MLN 配置界面项目（推荐）', description: '含 src/init.lua, src/main.lua, ui/main.lua, res/config.json', template: 'mln-ui' },
			{ label: '空白基础项目', description: '最小 AutoLua2 脚本骨架', template: 'blank' },
			{ label: '懒人精灵迁移项目', description: '含多点找色表与阻塞 showUI 骨架', template: 'lazyman' },
		], { placeHolder: '选择项目模板' });
		if (!tpl) { return; }

		const name = await qp.input({
			prompt: '输入项目名称（将作为文件夹名与 package.json 的 name）',
			value: 'my_script',
			validateInput: async v => !v.trim() ? '项目名称不能为空' : /[\\/:*?"<>|]/.test(v) ? '不能包含非法路径字符' : undefined,
		});
		if (!name) { return; }
		const version = await qp.input({ prompt: '初始版本号', value: '1.0.0' });
		if (version === undefined) { return; }
		const description = await qp.input({ prompt: '项目描述（可选）', value: '' });
		if (description === undefined) { return; }

		const docs = await service.backend.getDefaultDocumentsDir();
		const defaultUri = ws.getWorkspace().folders[0]?.uri ?? toFileUri(docs);
		const picked = await fileDialog.showOpenDialog({
			defaultUri,
			canSelectFiles: false,
			canSelectFolders: true,
			canSelectMany: false,
			openLabel: '在此目录下创建项目',
		});
		if (!picked?.[0]) { return; }

		const createdDir = await service.backend.createProject(picked[0].fsPath, tpl.template, name.trim(), version.trim() || '1.0.0', description.trim());
		const proj = await service.addExternalProject(createdDir);
		notify.info(`已创建 AutoLua2 项目「${proj.name}」: ${proj.rootPath}`);
		await editorService.openEditor({ resource: toFileUri(joinFsPath(proj.rootPath, 'src', 'main.lua')) });
		if (ws.getWorkspace().folders.length === 0) {
			void hostService.openWindow([{ folderUri: toFileUri(proj.rootPath) }], { forceNewWindow: false });
		}
	}, { icon: Codicon.newFolder, menu: [{ id: MenuId.ViewTitle, when: viewProjects, group: 'navigation', order: 1 }] });

	reg('autolua2.project.addExternal', '添加已有项目目录', async a => {
		const service = a.get(IAutoLua2WorkbenchService);
		const fileDialog = a.get(IFileDialogService);
		const notify = a.get(INotificationService);
		const docs = await service.backend.getDefaultDocumentsDir();
		const picked = await fileDialog.showOpenDialog({
			defaultUri: toFileUri(docs),
			canSelectFiles: false,
			canSelectFolders: true,
			canSelectMany: false,
			openLabel: '添加为 AutoLua2 项目',
		});
		if (!picked?.[0]) { return; }
		const proj = await service.addExternalProject(picked[0].fsPath);
		notify.info(`已添加并激活项目: ${proj.name} (v${proj.version})`);
	}, { icon: Codicon.folderOpened, menu: [{ id: MenuId.ViewTitle, when: viewProjects, group: 'navigation', order: 2 }] });

	reg('autolua2.project.removeExternal', '从列表移除项目', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const proj = isProjectArg(arg) ? arg : service.getActiveProject();
		if (!proj || proj.source !== 'external') { return; }
		const confirm = await a.get(IDialogService).confirm({ message: `确定从列表中移除「${proj.name}」吗？（不会删除磁盘文件）`, primaryButton: '移除' });
		if (confirm.confirmed) {
			await service.removeExternalProject(proj);
		}
	}, { icon: Codicon.trash });

	reg('autolua2.project.setActive', '设为活动项目', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const proj = isProjectArg(arg) ? arg : await pickProject(a);
		if (proj) {
			await service.setActiveProject(proj.id);
		}
	}, { icon: Codicon.check });

	reg('autolua2.project.selectActive', '切换活动项目', async a => {
		const service = a.get(IAutoLua2WorkbenchService);
		const qp = a.get(IQuickInputService);
		const cmd = a.get(ICommandService);
		const activeId = service.getActiveProject()?.id;
		const items: Array<IQuickPickItem & { project?: AutoLuaProject; action?: 'create' | 'add' }> = service.getProjects().map(p => ({
			label: `$(folder) ${p.name}`,
			description: `v${p.version}${p.id === activeId ? ' · 当前' : ''}`,
			detail: p.rootPath,
			project: p,
		}));
		items.push(
			{ label: '$(new-folder) 新建 AutoLua2 项目...', action: 'create' },
			{ label: '$(folder-opened) 添加已有项目目录...', action: 'add' }
		);
		const picked = await qp.pick(items, { placeHolder: '切换活动 AutoLua2 项目' });
		if (!picked) { return; }
		if (picked.action === 'create') { await cmd.executeCommand('autolua2.project.create'); }
		else if (picked.action === 'add') { await cmd.executeCommand('autolua2.project.addExternal'); }
		else if (picked.project) { await service.setActiveProject(picked.project.id); }
	});

	reg('autolua2.project.validate', '校验项目结构', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const notify = a.get(INotificationService);
		const proj = await pickProject(a, arg);
		if (!proj) { return; }
		const res = await service.backend.validateProject(proj.rootPath);
		const errors = res.issues.filter(i => i.severity === 'error');
		const warnings = res.issues.filter(i => i.severity === 'warning');
		service.logInfo(`项目校验 [${proj.name}]: ${res.fileCount} 个文件, ZIP ${(res.zipSize / 1024).toFixed(1)} KB, ${errors.length} 错误, ${warnings.length} 警告`);
		for (const issue of res.issues) {
			const prefix = issue.file ? `[${issue.file}] ` : '';
			if (issue.severity === 'error') { service.logError(`  ${prefix}${issue.message}`); }
			else { service.logWarn(`  ${prefix}${issue.message}`); }
		}
		if (res.issues.length === 0) {
			notify.info(`校验通过！${proj.name} v${proj.version} 共 ${res.fileCount} 个文件，ZIP ${(res.zipSize / 1024).toFixed(1)} KB。`);
		} else {
			service.showLogs(false);
			notify.warn(`校验完成：${errors.length} 个错误，${warnings.length} 个警告（详见「AutoLua2 Studio」日志）。`);
		}
	}, { icon: Codicon.checklist });

	reg('autolua2.project.exportZip', '导出项目 ZIP 包', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const notify = a.get(INotificationService);
		const proj = await pickProject(a, arg);
		if (!proj) { return; }
		const uri = await a.get(IFileDialogService).showSaveDialog({
			defaultUri: toFileUri(joinFsPath(dirNameFsPath(proj.rootPath), `${proj.name}_${proj.version}.zip`)),
			filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }],
		});
		if (!uri) { return; }
		const res = await service.backend.exportZip(proj.rootPath, proj.name, proj.version, uri.fsPath);
		notify.info(`已导出 ${baseNameFsPath(uri.fsPath)}（${res.fileCount} 个文件，${(res.bytes / 1024).toFixed(1)} KB）`);
	}, { icon: Codicon.fileZip });

	reg('autolua2.project.buildApk', '打包独立 APK (Standalone)', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const qp = a.get(IQuickInputService);
		const notify = a.get(INotificationService);
		const termService = a.get(ITerminalService);
		const proj = await pickProject(a, arg);
		if (!proj) { return; }
		const repo = await service.backend.resolveEngineRepoPath(proj.rootPath);
		if (!repo) {
			notify.error('未找到 autolua2 安卓源码仓库（含 build_standalone.bat），请在设置 autolua2.engineRepoPath 中指定。');
			return;
		}
		const appName = await qp.input({ prompt: '独立 APK 显示名称 (--app-name)', value: proj.name });
		if (appName === undefined) { return; }
		const defaultAppId = await service.backend.getStandalonePackageId(proj.name);
		const appId = await qp.input({ prompt: 'Android 包名 (--app-id)', value: defaultAppId });
		if (appId === undefined) { return; }

		const abiPick = await qp.pick([
			{ label: 'arm64-v8a（推荐，现代 64 位真机 / 最小包体）', value: 'arm64-v8a' },
			{ label: 'arm64-v8a,armeabi-v7a（主流真机）', value: 'arm64-v8a,armeabi-v7a' },
			{ label: 'x86,armeabi-v7a（模拟器 + 老真机）', value: 'x86,armeabi-v7a' },
			{ label: 'x86（仅 32 位 x86 模拟器）', value: 'x86' },
			{ label: 'armeabi-v7a', value: 'armeabi-v7a' },
			{ label: '全架构（体积较大）', value: '' },
		], { placeHolder: '选择目标 ABI 架构 (--abis)' });
		if (!abiPick) { return; }

		const launchPick = await qp.pick([
			{ label: '启动后直接运行脚本（推荐，脚本内可调用 showUI）', flags: [] as string[] },
			{ label: '启动后先显示配置 UI，不自动运行', flags: ['--show-ui', '--no-auto-run'] },
			{ label: '启动后同时显示配置 UI 并自动运行', flags: ['--show-ui'] },
		], { placeHolder: '选择独立 APK 启动行为' });
		if (!launchPick) { return; }

		const buildPick = await qp.pick([
			{ label: 'Debug（默认调试签名，速度快）', release: false },
			{ label: 'Release（发布包）', release: true },
		], { placeHolder: '选择构建类型' });
		if (!buildPick) { return; }

		const extraOpts = await qp.pick([
			{ label: '离线构建 (--offline)', flag: '--offline', picked: true },
			{ label: '打包 ML Kit 中文 OCR 模型 (--include-ocr)', flag: '--include-ocr', picked: false },
			{ label: '构建后自动安装到设备 (--install)', flag: '--install', picked: false },
			{ label: '安装后自动启动 (--launch)', flag: '--launch', picked: false },
		], { canPickMany: true, placeHolder: '可选构建参数' });
		if (!extraOpts) { return; }

		const args: string[] = ['--project', proj.rootPath];
		if (appName.trim()) { args.push('--app-name', appName.trim()); }
		if (appId.trim()) { args.push('--app-id', appId.trim()); }
		if (abiPick.value) { args.push('--abis', abiPick.value); }
		args.push(...launchPick.flags);
		if (buildPick.release) { args.push('--release'); }
		const flags = new Set(extraOpts.map(o => o.flag));
		if (flags.has('--offline')) { args.push('--offline'); }
		if (flags.has('--include-ocr')) { args.push('--include-ocr'); }
		if (flags.has('--launch')) { args.push('--launch'); }
		else if (flags.has('--install')) { args.push('--install'); }

		const activeDev = service.getActiveDevice();
		if ((flags.has('--install') || flags.has('--launch')) && activeDev?.adbSerial) {
			args.push('--device', activeDev.adbSerial);
		}

		const term = await termService.createTerminal({
			cwd: toFileUri(repo),
			config: { name: `AutoLua2 Build: ${proj.name}`, executable: isWindows ? 'cmd.exe' : undefined },
		});
		termService.setActiveInstance(term);
		await termService.revealActiveTerminal();
		let cmdLine: string;
		if (isWindows) {
			cmdLine = `build_standalone.bat ${args.map(quoteCmdArg).join(' ')}`;
		} else {
			const showUi = launchPick.flags.includes('--show-ui');
			const autoRun = !launchPick.flags.includes('--no-auto-run');
			const gArgs: string[] = [
				`./gradlew`,
				`:app:assembleStandalone${buildPick.release ? 'Release' : 'Debug'}`,
				quotePosixArg(`-PstandaloneProject=${proj.rootPath}`),
				quotePosixArg(`-PstandaloneAutoRun=${autoRun}`),
				quotePosixArg(`-PstandaloneShowUi=${showUi}`),
			];
			if (appName.trim()) { gArgs.push(quotePosixArg(`-PstandaloneAppName=${appName.trim()}`)); }
			if (appId.trim()) { gArgs.push(quotePosixArg(`-PstandaloneAppId=${appId.trim()}`)); }
			if (abiPick.value) { gArgs.push(quotePosixArg(`-PstandaloneAbis=${abiPick.value}`)); }
			if (flags.has('--include-ocr')) { gArgs.push(quotePosixArg('-PstandaloneIncludeOcr=true')); }
			if (flags.has('--offline')) { gArgs.push('--offline'); }
			cmdLine = gArgs.join(' ');
		}
		await term.sendText(cmdLine, true);
		service.logInfo(`已在终端启动独立 APK 打包: ${cmdLine}`);
	}, { icon: Codicon.package });

	reg('autolua2.project.editMeta', '编辑项目信息 (package.json)', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const qp = a.get(IQuickInputService);
		const proj = await pickProject(a, arg);
		if (!proj) { return; }
		const name = await qp.input({ prompt: '项目名称 (name)', value: proj.name });
		if (!name?.trim()) { return; }
		const version = await qp.input({ prompt: '版本号 (version)', value: proj.version });
		if (version === undefined) { return; }
		const description = await qp.input({ prompt: '描述 (description)', value: proj.description });
		if (description === undefined) { return; }
		await service.backend.updatePackageMeta(proj.rootPath, {
			name: name.trim(),
			version: version.trim() || proj.version,
			description: description.trim(),
		});
		await service.refreshProjects();
		a.get(INotificationService).info(`已更新 ${proj.name} 的 package.json`);
	}, { icon: Codicon.edit });

	reg('autolua2.project.bumpVersion', '递增修订版本号', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const proj = await pickProject(a, arg);
		if (!proj) { return; }
		const next = await service.backend.bumpVersion(proj.rootPath, proj.version);
		await service.refreshProjects();
		a.get(INotificationService).info(`${proj.name} 版本号已更新: ${proj.version} → ${next}`);
	}, { icon: Codicon.arrowUp });

	reg('autolua2.project.installTypes', '生成/更新 Lua API 类型提示', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const proj = await pickProject(a, arg);
		if (!proj) { return; }
		await service.backend.installLuaTypes(proj.rootPath);
		a.get(INotificationService).info('已生成 types/autolua2.d.lua 与 .luarc.json');
	}, { icon: Codicon.symbolInterface });

	reg('autolua2.project.newFile', '新建 Lua 脚本/模块', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const proj = await pickProject(a, arg);
		if (!proj) { return; }
		const rel = await a.get(IQuickInputService).input({ prompt: '输入相对于项目根目录的 Lua 文件路径', value: 'src/libs/helper.lua' });
		if (!rel?.trim()) { return; }
		const full = await service.backend.createLuaFile(proj.rootPath, rel.trim());
		await service.refreshProjects();
		await a.get(IEditorService).openEditor({ resource: toFileUri(full) });
	}, { icon: Codicon.newFile });

	reg('autolua2.project.openInNewWindow', '在新窗口打开项目', async (a, arg) => {
		const proj = await pickProject(a, arg);
		if (proj) {
			await a.get(IHostService).openWindow([{ folderUri: toFileUri(proj.rootPath) }], { forceNewWindow: true });
		}
	}, { icon: Codicon.window });

	reg('autolua2.project.revealInExplorer', '在资源管理器中显示', async (a, arg) => {
		const proj = await pickProject(a, arg);
		if (proj) {
			await a.get(ICommandService).executeCommand('revealFileInOS', toFileUri(proj.rootPath));
		}
	}, { icon: Codicon.folder });

	// ==================== Devices ====================
	reg('autolua2.device.refresh', '刷新设备列表', async a => {
		const count = await a.get(IAutoLua2WorkbenchService).refreshAdb();
		a.get(INotificationService).status(`已刷新 ADB 设备，检测到 ${count} 台`, { hideAfter: 3000 });
	}, { icon: Codicon.refresh, menu: [{ id: MenuId.ViewTitle, when: viewDevices, group: 'navigation', order: 3 }] });

	reg('autolua2.device.discover', '扫描局域网设备 (UDP)', async a => {
		const service = a.get(IAutoLua2WorkbenchService);
		const notify = a.get(INotificationService);
		await a.get(IProgressService).withProgress({ location: ProgressLocation.Notification, title: '正在扫描局域网 AutoLua2 设备 (UDP)...' }, async () => {
			const found = await service.discoverLan();
			if (found.length === 0) {
				notify.info('未扫描到局域网 AutoLua2 设备（请确认手机 App 已开启调试服务且处于同一网段）。');
			} else {
				notify.info(`扫描完成，发现 ${found.length} 台设备：${found.map(d => d.host).join(', ')}`);
			}
		});
	}, { icon: Codicon.radioTower, menu: [{ id: MenuId.ViewTitle, when: viewDevices, group: 'navigation', order: 2 }] });

	reg('autolua2.device.add', '添加设备 (TCP / 无线 ADB)', async a => {
		const service = a.get(IAutoLua2WorkbenchService);
		const qp = a.get(IQuickInputService);
		const notify = a.get(INotificationService);
		const mode = await qp.pick([
			{ label: 'TCP / Wi-Fi 调试设备 (AutoLua2 调试服务)', value: 'tcp' },
			{ label: '无线 ADB 设备 (adb connect host:port)', value: 'adb' },
		], { placeHolder: '选择添加设备方式' });
		if (!mode) { return; }
		if (mode.value === 'adb') {
			const addr = await qp.input({ prompt: '输入无线 ADB 地址 (host:port)', placeHolder: '192.168.1.100:5555' });
			if (!addr?.trim()) { return; }
			const out = await service.backend.connectWirelessAdb(addr.trim());
			notify.info(`ADB 连接结果: ${out}`);
			return;
		}
		const settings = service.getSettings();
		const hostInput = await qp.input({ prompt: '输入设备 IP 地址（可附带端口，如 192.168.1.100:8176）', placeHolder: '192.168.1.100' });
		if (!hostInput?.trim()) { return; }
		let host = hostInput.trim();
		let port = settings.defaultPort;
		const colon = host.lastIndexOf(':');
		if (colon > 0 && /^\d+$/.test(host.slice(colon + 1))) {
			port = Number.parseInt(host.slice(colon + 1), 10);
			host = host.slice(0, colon);
		} else {
			const pStr = await qp.input({ prompt: '调试端口', value: String(port) });
			if (pStr === undefined) { return; }
			port = Number.parseInt(pStr, 10) || settings.defaultPort;
		}
		const token = await qp.input({ prompt: '认证令牌 (Token)', value: settings.defaultToken });
		if (token === undefined) { return; }
		const name = await qp.input({ prompt: '设备别名', value: host });
		if (name === undefined) { return; }
		const saved = await service.saveDevice({ name: name.trim() || host, host, port, token: token.trim() || settings.defaultToken });
		notify.info(`已保存设备「${saved.name}」`);
	}, { icon: Codicon.add, menu: [{ id: MenuId.ViewTitle, when: viewDevices, group: 'navigation', order: 1 }] });

	reg('autolua2.device.edit', '编辑设备配置', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const qp = a.get(IQuickInputService);
		const dev = await pickDevice(a, arg);
		if (!dev || dev.origin !== 'saved') {
			a.get(INotificationService).warn('只能编辑手动保存的 TCP 设备。');
			return;
		}
		const name = await qp.input({ prompt: '设备别名', value: dev.name });
		if (name === undefined) { return; }
		const host = await qp.input({ prompt: 'IP 地址', value: dev.host ?? '' });
		if (!host?.trim()) { return; }
		const portStr = await qp.input({ prompt: '调试端口', value: String(dev.port) });
		if (portStr === undefined) { return; }
		const token = await qp.input({ prompt: '认证令牌', value: dev.token });
		if (token === undefined) { return; }
		await service.saveDevice({
			name: name.trim() || host.trim(),
			host: host.trim(),
			port: Number.parseInt(portStr, 10) || dev.port,
			token: token.trim() || dev.token,
			adbSerial: dev.adbSerial,
		}, dev.id);
		a.get(INotificationService).info('设备配置已更新。');
	}, { icon: Codicon.edit });

	reg('autolua2.device.remove', '删除已保存设备', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (!dev || dev.origin !== 'saved') { return; }
		const c = await a.get(IDialogService).confirm({ message: `确认删除已保存设备「${dev.name}」吗？`, primaryButton: '删除' });
		if (c.confirmed) {
			await service.removeSavedDevice(dev.id);
		}
	}, { icon: Codicon.trash });

	reg('autolua2.device.connect', '连接设备调试服务', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (!dev) { return; }
		const useAdbForward = dev.origin === 'adb' && Boolean(dev.adbSerial);
		const res = await connectDeviceWithAutoSetup(a, dev, { useAdbForward });
		if (!res) { return; }
		service.setActiveDevice(dev.id);
		notifyConnected(a.get(INotificationService), service, dev, useAdbForward, res);
	}, { icon: Codicon.plug });

	reg('autolua2.device.adbForwardConnect', '通过 ADB 端口转发连接', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (!dev) { return; }
		const res = await connectDeviceWithAutoSetup(a, dev, { useAdbForward: true });
		if (!res) { return; }
		service.setActiveDevice(dev.id);
		notifyConnected(a.get(INotificationService), service, dev, true, res);
	}, { icon: Codicon.link });

	reg('autolua2.device.disconnect', '断开设备连接', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (!dev) { return; }
		await service.backend.disconnectDevice(dev.id);
		a.get(INotificationService).status(`已断开设备: ${dev.name}`, { hideAfter: 3000 });
	}, { icon: Codicon.debugDisconnect });

	reg('autolua2.device.setActive', '设为活动设备', async (a, arg) => {
		const dev = await pickDevice(a, arg);
		if (dev) {
			a.get(IAutoLua2WorkbenchService).setActiveDevice(dev.id);
		}
	}, { icon: Codicon.check });

	reg('autolua2.device.selectActive', '切换活动设备', async a => {
		const service = a.get(IAutoLua2WorkbenchService);
		const qp = a.get(IQuickInputService);
		const cmd = a.get(ICommandService);
		const activeId = service.getActiveDevice()?.id;
		const items: Array<IQuickPickItem & { device?: ManagedDevice; action?: 'add' | 'discover' | 'refresh' }> = service.getDevices().map(d => ({
			label: `$(device-mobile) ${d.name}`,
			description: `${d.connected ? '已连接' : d.adbSerial ? 'ADB 就绪' : '未连接'}${d.id === activeId ? ' · 当前' : ''}`,
			detail: d.forwardedLocalPort ? `127.0.0.1:${d.forwardedLocalPort} → :${d.port}` : d.host ? `${d.host}:${d.port}` : d.adbSerial ?? '',
			device: d,
		}));
		items.push(
			{ label: '$(add) 添加设备 (TCP / 无线 ADB)...', action: 'add' },
			{ label: '$(radio-tower) 扫描局域网设备 (UDP)...', action: 'discover' },
			{ label: '$(refresh) 刷新 ADB 设备', action: 'refresh' }
		);
		const picked = await qp.pick(items, { placeHolder: '切换活动设备' });
		if (!picked) { return; }
		if (picked.action === 'add') { await cmd.executeCommand('autolua2.device.add'); }
		else if (picked.action === 'discover') { await cmd.executeCommand('autolua2.device.discover'); }
		else if (picked.action === 'refresh') { await service.refreshAdb(); }
		else if (picked.device) { service.setActiveDevice(picked.device.id); }
	});

	reg('autolua2.device.info', '查看设备详细信息', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (!dev) { return; }
		const detail = dev.adbSerial ? await service.backend.inspectAdbDevice(dev.adbSerial) : dev.adbInfo;
		const lines = [
			`名称: ${dev.name}`,
			`来源: ${dev.origin}`,
			`调试地址: ${dev.forwardedLocalPort ? `127.0.0.1:${dev.forwardedLocalPort} → :${dev.port}` : dev.host ? `${dev.host}:${dev.port}` : '未设置'}`,
			`TCP 连接: ${dev.connected ? '已连接' : '未连接'} (${formatAleState(dev.workerState)})`,
			`UI 热重载: ${dev.uiDebugConnected ? '已连接' : '未连接'}`,
			dev.adbSerial ? `ADB 序列号: ${dev.adbSerial}` : undefined,
			detail?.model ? `型号: ${detail.model}` : undefined,
			detail?.androidVersion ? `Android: ${detail.androidVersion} (API ${detail.sdkInt ?? '?'})` : undefined,
			detail?.resolution ? `分辨率: ${detail.resolution} (density=${detail.density ?? '?'})` : undefined,
			detail?.abiList ? `ABI: ${detail.abiList}` : undefined,
			detail?.ipAddress ? `局域网 IP: ${detail.ipAddress}` : undefined,
			detail?.hasRoot !== undefined ? `Root (su): ${detail.hasRoot ? '可用' : '未检测到'}` : undefined,
			detail?.autoluaPackages ? `已安装包: ${detail.autoluaPackages.join(', ') || '无'}` : undefined,
		].filter((x): x is string => Boolean(x));
		service.logInfo(`=== 设备信息 ===\n${lines.join('\n')}`);
		await a.get(IDialogService).info(`设备信息: ${dev.name}`, lines.join('\n'));
	}, { icon: Codicon.info });

	reg('autolua2.device.launchApp', '启动设备上 AutoLua2 应用', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (!dev?.adbSerial) { throw new Error('该设备未关联 ADB。'); }
		const pkg = await pickTargetPackage(a, dev);
		if (!pkg) { return; }
		let uiOnly = false;
		if (pkg.startsWith(STANDALONE_PKG_PREFIX)) {
			const mode = await a.get(IQuickInputService).pick([
				{ label: '正常启动（直接运行脚本）', uiOnly: false },
				{ label: '仅打开配置 UI (OPEN_UI_ONLY)', uiOnly: true },
			], { placeHolder: `启动 ${pkg}` });
			if (!mode) { return; }
			uiOnly = mode.uiOnly;
		}
		await service.backend.launchApp(dev.adbSerial, pkg, uiOnly);
		a.get(INotificationService).info(`已启动 ${pkg}`);
	}, { icon: Codicon.rocket });

	reg('autolua2.device.grantPermissions', '授予悬浮窗与通知权限 (ADB)', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (!dev?.adbSerial) { throw new Error('该设备未关联 ADB。'); }
		const pkg = await pickTargetPackage(a, dev);
		if (!pkg) { return; }
		const notes = await service.backend.grantPermissions(dev.adbSerial, pkg);
		service.logInfo(`权限授予 [${pkg}]: ${notes.join('; ')}`);
		a.get(INotificationService).info(`权限设置完成 (${pkg}): ${notes.join(' | ')}`);
	}, { icon: Codicon.shield });

	reg('autolua2.device.installApk', '安装 APK 到设备 (ADB)', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (!dev?.adbSerial) { throw new Error('该设备未关联 ADB。'); }
		const repo = await service.backend.resolveEngineRepoPath(service.getActiveProject()?.rootPath);
		const picked = await a.get(IFileDialogService).showOpenDialog({
			defaultUri: repo ? toFileUri(joinFsPath(repo, 'app', 'build', 'outputs', 'apk')) : undefined,
			filters: [{ name: 'Android APK', extensions: ['apk'] }],
			openLabel: '安装到设备',
		});
		if (!picked?.[0]) { return; }
		await a.get(IProgressService).withProgress({ location: ProgressLocation.Notification, title: `正在安装 ${baseNameFsPath(picked[0].fsPath)}...` }, async () => {
			const out = await service.backend.installApk(dev.adbSerial!, picked[0].fsPath);
			service.logInfo(`APK 安装结果 [${dev.name}]: ${out}`);
			a.get(INotificationService).info(`安装完成: ${out}`);
		});
		await service.refreshAdb();
	}, { icon: Codicon.cloudUpload });

	reg('autolua2.device.toggleLogcat', '开启/停止设备 Logcat 日志', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (!dev?.adbSerial) { throw new Error('该设备未关联 ADB。'); }
		const res = await service.backend.toggleLogcat(dev.adbSerial);
		if (res.started) {
			service.showLogcat(true);
		} else {
			a.get(INotificationService).info(`已停止 [${dev.name}] 的 Logcat 日志。`);
		}
	}, { icon: Codicon.output });

	reg('autolua2.device.connectUiDebug', '连接/断开 UI 热重载调试', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (!dev) { return; }
		if (dev.uiDebugConnected) {
			await service.backend.disconnectUiDebug(dev.id);
			a.get(INotificationService).info(`已断开 [${dev.name}] 的 UI 热重载会话。`);
			return;
		}
		await a.get(IProgressService).withProgress({ location: ProgressLocation.Notification, title: `正在连接 [${dev.name}] UI 热重载...` }, async () => {
			await service.backend.connectUiDebug(dev.id);
		});
		a.get(INotificationService).info(`已建立 [${dev.name}] UI 热重载会话。`);
	}, { icon: Codicon.preview });

	reg('autolua2.device.reloadUi', '推送并热重载 UI 界面', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (!dev) { return; }
		const proj = await pickProject(a);
		if (!proj) { return; }
		if (!dev.uiDebugConnected) {
			await service.backend.connectUiDebug(dev.id);
		}
		await service.backend.reloadUi(dev.id, proj.rootPath);
		a.get(INotificationService).status(`已热重载 UI: ${proj.name}`, { hideAfter: 3000 });
	}, { icon: Codicon.sync });

	reg('autolua2.device.listRemoteProjects', '查看设备已部署项目 (ADB)', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (!dev?.adbSerial) { throw new Error('该设备未关联 ADB。'); }
		const list = await service.backend.listRemoteProjects(dev.adbSerial);
		if (list.length === 0) {
			a.get(INotificationService).info(`设备 [${dev.name}] 上未发现已部署的 AutoLua2 项目。`);
			return;
		}
		const picked = await a.get(IQuickInputService).pick(
			list.map(r => ({ label: `${r.name} (v${r.version})`, description: `${r.kind === 'standalone' ? '独立版' : '完整版'} · ${r.packageName}`, detail: r.remotePath, entry: r })),
			{ placeHolder: `设备 [${dev.name}] 已部署项目（共 ${list.length} 个）` }
		);
		if (picked) {
			await a.get(IClipboardService).writeText(picked.entry.remotePath);
			a.get(INotificationService).info(`已复制设备路径: ${picked.entry.remotePath}`);
		}
	}, { icon: Codicon.listTree });

	reg('autolua2.device.pullConfig', '拉取设备 res/config.json', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (!dev?.adbSerial) { throw new Error('该设备未关联 ADB。'); }
		const remotes = await service.backend.listRemoteProjects(dev.adbSerial);
		if (remotes.length === 0) { throw new Error('设备上未发现已部署项目。'); }
		const picked = await a.get(IQuickInputService).pick(
			remotes.map(r => ({ label: `${r.name} (v${r.version})`, description: r.packageName, detail: r.remotePath, entry: r })),
			{ placeHolder: '选择要拉取 res/config.json 的远端项目' }
		);
		if (!picked) { return; }
		const activeProj = service.getActiveProject();
		const docs = await service.backend.getDefaultDocumentsDir();
		const saveUri = await a.get(IFileDialogService).showSaveDialog({
			defaultUri: toFileUri(activeProj ? joinFsPath(activeProj.rootPath, 'res', 'config.json') : joinFsPath(docs, `${picked.entry.name}_config.json`)),
			filters: [{ name: 'JSON', extensions: ['json'] }],
		});
		if (!saveUri) { return; }
		await service.backend.pullFile(dev.adbSerial, `${picked.entry.remotePath}/res/config.json`, saveUri.fsPath);
		a.get(INotificationService).info(`已拉取配置到: ${saveUri.fsPath}`);
	}, { icon: Codicon.cloudDownload });

	// ==================== Script Run / Debug / Deploy ====================
	reg('autolua2.script.runProject', '运行当前项目', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const proj = await pickProject(a, arg);
		if (!proj) { return; }
		await service.setActiveProject(proj.id);
		const dev = await pickDevice(a);
		if (!dev) { return; }
		let connected = dev;
		if (!dev.connected) {
			const res = await connectDeviceWithAutoSetup(a, dev, { useAdbForward: dev.origin === 'adb' && Boolean(dev.adbSerial) });
			if (!res) { return; }
			connected = res.device;
			if (res.missingOverlay) {
				promptMissingOverlay(
					a.get(INotificationService),
					service,
					dev,
					`已连接到 ${dev.name}，但尚未开启悬浮窗权限，如需显示悬浮控制球请允许「显示在其他应用的上层」。`
				);
			}
		}
		if (isWorkerBusyState(connected.workerState)) {
			await service.backend.stopScript(dev.id);
			await waitForWorkerIdle(service, dev.id, 3000);
		}
		service.showLogs(true);
		await service.backend.runCode(dev.id, 'loadfile("init.lua")()\nloadfile("main.lua")()');
		service.logInfo(`已在 [${dev.name}] 上运行项目: ${proj.name} v${proj.version}`);
	}, {
		icon: Codicon.play,
		menu: [
			{ id: MenuId.TitleBarAdjacentCenter, when: isIdle, group: 'autolua2', order: 1 },
			{ id: MenuId.EditorTitle, when: ContextKeyExpr.and(isLua, isIdle), group: 'navigation', order: 1 },
		],
	});

	reg('autolua2.script.stop', '停止脚本', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (!dev) { return; }
		await service.backend.stopScript(dev.id);
		service.logInfo(`已向 [${dev.name}] 发送停止信号 (kInterrupt)`);
	}, {
		icon: Codicon.debugStop,
		menu: [
			{ id: MenuId.TitleBarAdjacentCenter, when: isRunning, group: 'autolua2', order: 1 },
			{ id: MenuId.EditorTitle, when: ContextKeyExpr.and(isLua, isRunning), group: 'navigation', order: 1 },
		],
	});

	reg('autolua2.script.debugProject', '调试当前项目 (支持断点)', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const proj = await pickProject(a, arg);
		if (!proj) { return; }
		await service.setActiveProject(proj.id);
		const dev = await pickDevice(a);
		if (!dev) { return; }
		await a.get(IDebugService).startDebugging(undefined, {
			type: 'autolua2',
			request: 'launch',
			name: `AutoLua2: ${proj.name}`,
			mode: 'project',
			projectPath: proj.rootPath,
			deviceId: dev.id,
			enableBreakpoints: true,
		} as unknown as { type: string; name: string; request: string });
	}, {
		icon: Codicon.debugAlt,
		menu: [
			{ id: MenuId.TitleBarAdjacentCenter, group: 'autolua2', order: 2 },
			{ id: MenuId.EditorTitle, when: isLua, group: 'navigation', order: 2 },
		],
	});

	reg('autolua2.script.runFile', '运行当前 Lua 文件', async a => {
		const service = a.get(IAutoLua2WorkbenchService);
		const editor = service.getLastLuaEditor();
		if (!editor?.hasModel()) { throw new Error('请先打开一个 Lua 文件。'); }
		const dev = await pickDevice(a);
		if (!dev) { return; }
		const fsPath = editor.getModel().uri.fsPath;
		const owner = service.getProjectForFile(fsPath);
		if (owner) { await service.setActiveProject(owner.id); }
		if (!dev.connected) {
			const res = await connectDeviceWithAutoSetup(a, dev, { useAdbForward: dev.origin === 'adb' && Boolean(dev.adbSerial) });
			if (!res) { return; }
		}
		service.showLogs(true);
		await service.backend.runCode(dev.id, editor.getModel().getValue());
		service.logInfo(`已在 [${dev.name}] 上运行文件: ${baseNameFsPath(fsPath)}`);
	}, {
		icon: Codicon.run,
		menu: [
			{ id: MenuId.EditorTitle, when: isLua, group: 'navigation', order: 3 },
			{ id: MenuId.EditorContext, when: isLua, group: 'autolua2', order: 3 },
		],
	});

	reg('autolua2.script.runSelection', '运行选中代码片段', async a => {
		const service = a.get(IAutoLua2WorkbenchService);
		const ctrl = a.get(IEditorService).activeTextEditorControl;
		if (!isCodeEditor(ctrl) || !ctrl.hasModel()) { throw new Error('请先在编辑器中选中 Lua 代码。'); }
		const sel = ctrl.getSelection();
		if (sel.isEmpty()) { throw new Error('请先选中要执行的 Lua 代码片段。'); }
		const code = ctrl.getModel().getValueInRange(sel);
		const dev = await pickDevice(a);
		if (!dev) { return; }
		if (!dev.connected) {
			const res = await connectDeviceWithAutoSetup(a, dev, { useAdbForward: dev.origin === 'adb' && Boolean(dev.adbSerial) });
			if (!res) { return; }
		}
		service.showLogs(true);
		await service.backend.runCode(dev.id, code);
		service.logInfo(`已在 [${dev.name}] 上运行选中代码 (${code.length} 字符)`);
	}, {
		icon: Codicon.playCircle,
		menu: [{ id: MenuId.EditorContext, when: ContextKeyExpr.and(isLua, EditorContextKeys.hasNonEmptySelection), group: 'autolua2', order: 1 }],
	});

	reg('autolua2.script.pause', '暂停脚本', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (dev) { await service.backend.pauseScript(dev.id); }
	}, {
		icon: Codicon.debugPause,
		menu: [
			{ id: MenuId.TitleBarAdjacentCenter, when: ContextKeyExpr.and(isRunning, isNotPaused), group: 'autolua2', order: 1.5 },
			{ id: MenuId.EditorTitle, when: ContextKeyExpr.and(isLua, isRunning, isNotPaused), group: 'navigation', order: 1.5 },
		],
	});

	reg('autolua2.script.resume', '恢复脚本', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const dev = await pickDevice(a, arg);
		if (dev) { await service.backend.resumeScript(dev.id); }
	}, {
		icon: Codicon.debugContinue,
		menu: [
			{ id: MenuId.TitleBarAdjacentCenter, when: isPaused, group: 'autolua2', order: 1.5 },
			{ id: MenuId.EditorTitle, when: ContextKeyExpr.and(isLua, isPaused), group: 'navigation', order: 1.5 },
		],
	});

	reg('autolua2.script.deploy', '下发项目到设备', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const proj = isDeviceArg(arg) ? await pickProject(a) : await pickProject(a, arg);
		if (!proj) { return; }
		const dev = isDeviceArg(arg) ? (service.getDeviceById(arg.id) ?? arg) : await pickDevice(a);
		if (!dev) { return; }
		const options: Array<IQuickPickItem & { method: 'http' | 'adb-full' | 'adb-standalone' }> = [];
		if (dev.host || dev.connected || dev.adbSerial) {
			options.push({ label: 'HTTP 调试接口下发 ZIP (POST /<projectName>)', description: '需 App 开启调试服务，上限 10 MiB', method: 'http' });
		}
		if (dev.adbSerial) {
			const pkgId = await service.backend.getStandalonePackageId(proj.name);
			options.push(
				{ label: 'ADB 直推 → 完整版 AutoLua2 App', description: '保留已有 res/config.json，更新 configure.json', method: 'adb-full' },
				{ label: 'ADB 直推 → 独立版 Standalone App', description: `${pkgId}（保留 config.json 并写入 stamp）`, method: 'adb-standalone' }
			);
		}
		if (options.length === 0) { throw new Error('目标设备既无 IP/调试连接也无 ADB 序列号，无法下发。'); }
		const picked = options.length === 1 ? options[0] : await a.get(IQuickInputService).pick(options, { placeHolder: `下发 ${proj.name} 到 ${dev.name}` });
		if (!picked) { return; }
		await a.get(IProgressService).withProgress({ location: ProgressLocation.Notification, title: `正在下发 ${proj.name} → ${dev.name}...` }, async () => {
			await deploySingle(service, proj, dev, picked.method);
		});
		a.get(INotificationService).info(`下发成功: ${proj.name} v${proj.version} → ${dev.name}`);
	}, {
		icon: Codicon.cloudUpload,
		menu: [
			{ id: MenuId.TitleBarAdjacentCenter, group: 'autolua2', order: 3 },
			{ id: MenuId.EditorTitle, when: isLua, group: 'navigation', order: 4 },
		],
	});

	reg('autolua2.script.deployBatch', '批量下发到多台设备', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const qp = a.get(IQuickInputService);
		const proj = await pickProject(a, arg);
		if (!proj) { return; }
		const devices = service.getDevices().filter(d => d.connected || d.host || d.adbSerial);
		if (devices.length === 0) { throw new Error('没有可下发的设备。'); }
		const pickedDevs = await qp.pick(
			devices.map(d => ({ label: d.name, description: d.connected ? '已连接' : d.adbSerial ? 'ADB' : 'HTTP', device: d, picked: d.connected })),
			{ canPickMany: true, placeHolder: `选择要批量下发 ${proj.name} 的设备` }
		);
		if (!pickedDevs?.length) { return; }
		const methodPick = await qp.pick([
			{ label: 'HTTP 调试接口（默认）', method: 'http' as const },
			{ label: 'ADB 直推 → 完整版 App', method: 'adb-full' as const },
			{ label: 'ADB 直推 → 独立版 App', method: 'adb-standalone' as const },
		], { placeHolder: '选择批量下发方式' });
		if (!methodPick) { return; }
		let ok = 0;
		const failed: string[] = [];
		await a.get(IProgressService).withProgress({ location: ProgressLocation.Notification, title: `批量下发 ${proj.name} (${pickedDevs.length} 台)...` }, async () => {
			await Promise.all(pickedDevs.map(async item => {
				try {
					await deploySingle(service, proj, item.device, methodPick.method);
					ok++;
				} catch (err) {
					failed.push(`${item.device.name}: ${err instanceof Error ? err.message : String(err)}`);
				}
			}));
		});
		if (failed.length === 0) {
			a.get(INotificationService).info(`批量下发完成：${ok}/${pickedDevs.length} 台成功。`);
		} else {
			service.logError(`批量下发部分失败:\n${failed.join('\n')}`);
			service.showLogs(false);
			a.get(INotificationService).warn(`批量下发完成：${ok} 成功，${failed.length} 失败（详见日志）。`);
		}
	}, { icon: Codicon.broadcast });

	reg('autolua2.script.runBatch', '批量运行 (已连接设备)', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const proj = await pickProject(a, arg);
		if (!proj) { return; }
		await service.setActiveProject(proj.id);
		const connected = service.getConnectedDevices();
		if (connected.length === 0) { throw new Error('当前没有已连接的调试设备。'); }
		const picked = await a.get(IQuickInputService).pick(
			connected.map(d => ({ label: d.name, device: d, picked: true })),
			{ canPickMany: true, placeHolder: `选择要批量运行 ${proj.name} 的已连接设备` }
		);
		if (!picked?.length) { return; }
		service.showLogs(true);
		await Promise.all(picked.map(item => service.backend.runCode(item.device.id, 'loadfile("init.lua")()\nloadfile("main.lua")()')));
		a.get(INotificationService).info(`已向 ${picked.length} 台设备发送运行指令。`);
	}, { icon: Codicon.runAll });

	reg('autolua2.script.stopBatch', '批量停止 (已连接设备)', async a => {
		const service = a.get(IAutoLua2WorkbenchService);
		const connected = service.getConnectedDevices();
		if (connected.length === 0) { throw new Error('当前没有已连接的调试设备。'); }
		const picked = await a.get(IQuickInputService).pick(
			connected.map(d => ({ label: d.name, description: formatAleState(d.workerState), device: d, picked: true })),
			{ canPickMany: true, placeHolder: '选择要批量停止的已连接设备' }
		);
		if (!picked?.length) { return; }
		await Promise.all(picked.map(item => service.backend.stopScript(item.device.id)));
		a.get(INotificationService).info(`已向 ${picked.length} 台设备发送停止指令。`);
	}, { icon: Codicon.stopCircle });

	// ==================== Color Assistant & Logs ====================
	reg('autolua2.colorAssistant.open', '打开图色助手', async (a, arg) => {
		await a.get(IAutoLua2WorkbenchService).openColorAssistant({ deviceId: isDeviceArg(arg) ? arg.id : undefined });
	}, {
		icon: Codicon.symbolColor,
		menu: [
			{ id: MenuId.TitleBarAdjacentCenter, group: 'autolua2', order: 4 },
			{ id: MenuId.ViewTitle, when: viewControl, group: 'navigation', order: 1 },
			{ id: MenuId.EditorTitle, when: isLua, group: 'navigation', order: 5 },
		],
	});

	reg('autolua2.colorAssistant.captureAndOpen', '截图并打开图色助手', async (a, arg) => {
		await a.get(IAutoLua2WorkbenchService).openColorAssistant({
			deviceId: isDeviceArg(arg) ? arg.id : undefined,
			captureNow: true,
		});
	}, { icon: Codicon.deviceCamera });

	reg('autolua2.colorAssistant.previewSelection', '在图色助手中预览选中图色代码', async a => {
		const ctrl = a.get(IEditorService).activeTextEditorControl;
		if (!isCodeEditor(ctrl) || !ctrl.hasModel()) { throw new Error('请先选中图色代码。'); }
		const sel = ctrl.getSelection();
		if (sel.isEmpty()) { throw new Error('请先选中一段图色表达式（如 findFeature / isFeature / 懒人精灵找色表）。'); }
		await a.get(IAutoLua2WorkbenchService).openColorAssistant({ parseSnippet: ctrl.getModel().getValueInRange(sel) });
	}, {
		icon: Codicon.eye,
		menu: [{ id: MenuId.EditorContext, when: ContextKeyExpr.and(isLua, EditorContextKeys.hasNonEmptySelection), group: 'autolua2', order: 2 }],
	});

	reg('autolua2.logs.show', '打开 AutoLua2 输出日志', a => {
		a.get(IAutoLua2WorkbenchService).showLogs(false);
	}, { icon: Codicon.terminal, menu: [{ id: MenuId.ViewTitle, when: viewControl, group: 'navigation', order: 2 }] });

	// Suppress unused URI import
	void URI;
}
