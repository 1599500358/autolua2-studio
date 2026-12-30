/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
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
import {
	AGENT_APP_PACKAGE,
	ERR_AGENT_APK_NOT_FOUND,
	IAutoLua2ConnectResult,
	resolveProjectPackageId,
} from '../../../../platform/autolua2/common/autolua2.js';
import {
	AutoLuaProject,
	ManagedDevice,
	ProjectTemplateKind,
	formatAleState,
} from '../../../../platform/autolua2/common/autolua2TypesModel.js';
import { buildLuaEntrySnippet } from '../../../../platform/autolua2/common/luaDebugHook.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { IWorkspaceEditingService } from '../../../services/workspaces/common/workspaceEditing.js';
import { IDebugService } from '../../debug/common/debug.js';
import {
	AUTOLUA2_WORKER_PAUSED,
	AUTOLUA2_WORKER_RUNNING,
	IAutoLua2WorkbenchService,
	baseNameFsPath,
	dirNameFsPath,
	isWorkerBusyState,
	joinFsPath,
	toFileUri,
	waitForWorkerIdle,
} from './autoLua2Service.js';
import {
	AUTOLUA2_CONTROL_VIEW_ID,
	AUTOLUA2_DEVICES_VIEW_ID,
	AUTOLUA2_PROJECTS_VIEW_ID,
} from './autoLua2Views.js';

const CATEGORY = localize2('autolua2.category', "AutoLua2");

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
	const info = dev.adbInfo?.autoluaPackages ? dev.adbInfo : await service.backend.inspectAdbDevice(dev.adbSerial!);
	const installed = info.autoluaPackages ?? [];
	if (installed.length === 0) {
		throw new Error('设备上未检测到已安装的 AutoLua2 Agent 或独立版 APK。');
	}
	if (installed.length === 1) {
		return installed[0];
	}
	const metaByPkg = new Map((info.standalonePackages ?? []).map(m => [m.packageName, m]));
	const picked = await qp.pick(
		installed.map(pkg => {
			const meta = metaByPkg.get(pkg);
			const desc = pkg === AGENT_APP_PACKAGE
				? 'AutoLua2 Agent (联调版)'
				: meta?.projectName ? `独立版 · ${meta.projectName}` : '独立版 Standalone App';
			return { label: pkg, description: desc };
		}),
		{ placeHolder: '选择目标应用包名' }
	);
	return picked?.label;
}

async function connectDeviceWithAutoSetup(
	accessor: ServicesAccessor,
	dev: ManagedDevice,
	opts: { useAdbForward: boolean }
): Promise<IAutoLua2ConnectResult | undefined> {
	const service = accessor.get(IAutoLua2WorkbenchService);
	const progressService = accessor.get(IProgressService);
	const fileDialog = accessor.get(IFileDialogService);

	await service.assertWorkspaceTrusted('连接设备调试服务');
	if (!(await service.confirmDeviceConnection(dev))) {
		return undefined;
	}

	let cancelled = false;

	return progressService.withProgress(
		{ location: ProgressLocation.Notification, title: `正在连接 ${dev.name}`, cancellable: true },
		async progress => {
			const listener = service.backend.onDidConnectProgress(ev => {
				if (ev.deviceId === dev.id) {
					progress.report({ message: ev.message });
				}
			});
			try {
				const projectRoot = service.getActiveProject()?.rootPath;
				let res: IAutoLua2ConnectResult;
				try {
					res = await service.backend.ensureConnected(dev.id, {
						useAdbForward: opts.useAdbForward,
						projectRoot,
					});
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					if (cancelled || !msg.includes(ERR_AGENT_APK_NOT_FOUND)) {
						throw err;
					}
					progress.report({ message: '未找到本地 AutoLua2 Agent APK，请手动选择安装包...' });
					const picked = await fileDialog.showOpenDialog({
						filters: [{ name: 'Android APK', extensions: ['apk'] }],
						openLabel: '安装并连接',
					});
					if (!picked?.[0] || cancelled) {
						return undefined;
					}
					await service.allowUserSelectedPaths([picked[0].fsPath]);
					res = await service.backend.ensureConnected(dev.id, {
						useAdbForward: opts.useAdbForward,
						projectRoot,
						apkPath: picked[0].fsPath,
					});
				}
				return res.cancelled || cancelled ? undefined : res;
			} finally {
				listener.dispose();
			}
		},
		() => {
			cancelled = true;
			void service.backend.cancelAutoConnect(dev.id);
		}
	);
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
			void service.backend.grantPermissions(serial, AGENT_APP_PACKAGE).then(notes => {
				service.logInfo(`权限授予 [${AGENT_APP_PACKAGE}]: ${notes.join('; ')}`);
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
	res: { installedNow: boolean; upgradedNow?: boolean; missingOverlay: boolean }
): void {
	const action = res.upgradedNow ? '已自动升级 AutoLua2 Agent 并' : res.installedNow ? '已自动安装 AutoLua2 Agent 并' : '已';
	const prefix = viaAdb
		? `${action}通过 ADB 端口转发连接到: ${dev.name}`
		: `${action}连接到设备: ${dev.name}`;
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

async function deployStandaloneAdb(
	service: IAutoLua2WorkbenchService,
	proj: AutoLuaProject,
	dev: ManagedDevice
): Promise<{ packageName: string; fileCount: number }> {
	const pkgId = resolveProjectPackageId(proj.packageJson);
	const preserve = proj.packageJson.android?.preserveConfigPaths;
	const res = await service.backend.deployViaAdb(dev.id, proj.rootPath, proj.name, proj.version, pkgId, preserve);
	return { packageName: res.packageName, fileCount: res.fileCount };
}

async function ensureProjectInExplorer(accessor: ServicesAccessor, projectRoot: string): Promise<void> {
	const ws = accessor.get(IWorkspaceContextService);
	const wsEdit = accessor.get(IWorkspaceEditingService);
	const norm = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
	const target = norm(projectRoot);
	const exists = ws.getWorkspace().folders.some(f => f.uri.scheme === 'file' && norm(f.uri.fsPath) === target);
	if (!exists) {
		await wsEdit.addFolders([{ uri: toFileUri(projectRoot) }], true);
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
		await service.allowUserSelectedPaths([picked[0].fsPath]);

		const createdDir = await service.backend.createProject(picked[0].fsPath, tpl.template, name.trim(), version.trim() || '1.0.0', description.trim());
		const proj = await service.addExternalProject(createdDir);
		await ensureProjectInExplorer(a, proj.rootPath);
		notify.info(`已创建 AutoLua2 项目「${proj.name}」: ${proj.rootPath}`);
		await editorService.openEditor({ resource: toFileUri(joinFsPath(proj.rootPath, 'src', 'main.lua')) });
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
		await service.allowUserSelectedPaths([picked[0].fsPath]);
		const proj = await service.addExternalProject(picked[0].fsPath);
		await ensureProjectInExplorer(a, proj.rootPath);
		notify.info(`已添加并激活项目: ${proj.name} (v${proj.version})`);
	}, { icon: Codicon.folderOpened, menu: [{ id: MenuId.ViewTitle, when: viewProjects, group: 'navigation', order: 2 }] });

	reg('autolua2.project.openInExplorer', '在侧边栏 Explorer 中显示项目', async (a, arg) => {
		const proj = await pickProject(a, arg);
		if (!proj) { return; }
		await ensureProjectInExplorer(a, proj.rootPath);
		await a.get(ICommandService).executeCommand('workbench.view.explorer');
	}, { icon: Codicon.files });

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
		await service.allowUserSelectedPaths([uri.fsPath]);
		const res = await service.backend.exportZip(proj.rootPath, proj.name, proj.version, uri.fsPath);
		notify.info(`已导出 ${baseNameFsPath(uri.fsPath)}（${res.fileCount} 个文件，${(res.bytes / 1024).toFixed(1)} KB）`);
	}, { icon: Codicon.fileZip });

	reg('autolua2.project.buildApk', '打包独立 APK (Standalone)', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const proj = isProjectArg(arg) ? arg : service.getActiveProject();
		if (proj) {
			await service.setActiveProject(proj.id);
		}
		await service.openBuildEditor(proj?.rootPath);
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
		const service = a.get(IAutoLua2WorkbenchService);
		await service.assertWorkspaceTrusted('刷新 ADB 设备');
		const count = await service.refreshAdb();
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
			await service.assertWorkspaceTrusted('连接无线 ADB 设备');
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
		const token = await qp.input({ prompt: '认证令牌 (Token)', value: settings.defaultToken, password: true });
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
		const token = await qp.input({ prompt: '认证令牌', value: dev.token, password: true });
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

	reg('autolua2.device.launchApp', '启动设备上 AutoLua2 Agent / 独立应用', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		await service.assertWorkspaceTrusted('启动设备应用');
		const dev = await pickDevice(a, arg);
		if (!dev?.adbSerial) { throw new Error('该设备未关联 ADB。'); }
		const pkg = await pickTargetPackage(a, dev);
		if (!pkg) { return; }
		let uiOnly = false;
		if (pkg !== AGENT_APP_PACKAGE) {
			const mode = await a.get(IQuickInputService).pick([
				{ label: '正常启动（按 launchMode 运行）', uiOnly: false },
				{ label: '仅打开配置首页 (OPEN_UI_ONLY)', uiOnly: true },
			], { placeHolder: `启动 ${pkg}` });
			if (!mode) { return; }
			uiOnly = mode.uiOnly;
		}
		await service.backend.launchApp(dev.adbSerial, pkg, uiOnly);
		a.get(INotificationService).info(`已启动 ${pkg}`);
	}, { icon: Codicon.rocket });

	reg('autolua2.device.grantPermissions', '授予悬浮窗与通知权限 (ADB)', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		await service.assertWorkspaceTrusted('授予设备应用权限');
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
		await service.assertWorkspaceTrusted('安装 APK 到设备');
		const dev = await pickDevice(a, arg);
		if (!dev?.adbSerial) { throw new Error('该设备未关联 ADB。'); }
		const repo = await service.backend.resolveEngineRepoPath(service.getActiveProject()?.rootPath);
		const picked = await a.get(IFileDialogService).showOpenDialog({
			defaultUri: repo ? toFileUri(joinFsPath(repo, 'app', 'build', 'outputs', 'apk')) : undefined,
			filters: [{ name: 'Android APK', extensions: ['apk'] }],
			openLabel: '安装到设备',
		});
		if (!picked?.[0]) { return; }
		await service.allowUserSelectedPaths([picked[0].fsPath]);
		await a.get(IProgressService).withProgress({ location: ProgressLocation.Notification, title: `正在安装 ${baseNameFsPath(picked[0].fsPath)}...` }, async () => {
			const out = await service.backend.installApk(dev.adbSerial!, picked[0].fsPath);
			service.logInfo(`APK 安装结果 [${dev.name}]: ${out}`);
			a.get(INotificationService).info(`安装完成: ${out}`);
		});
		await service.refreshAdb();
	}, { icon: Codicon.cloudUpload });

	reg('autolua2.device.toggleLogcat', '开启/停止设备 Logcat 日志', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		await service.assertWorkspaceTrusted('开启/停止设备 Logcat 日志');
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
		await service.assertWorkspaceTrusted('连接 UI 热重载调试');
		if (!(await service.confirmDeviceConnection(dev))) { return; }
		await a.get(IProgressService).withProgress({ location: ProgressLocation.Notification, title: `正在连接 [${dev.name}] UI 热重载...` }, async () => {
			await service.backend.connectUiDebug(dev.id);
		});
		a.get(INotificationService).info(`已建立 [${dev.name}] UI 热重载会话。`);
	}, { icon: Codicon.preview });

	reg('autolua2.device.reloadUi', '推送并热重载 UI 界面', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		await service.assertWorkspaceTrusted('推送并热重载 UI 界面');
		const dev = await pickDevice(a, arg);
		if (!dev) { return; }
		const proj = await pickProject(a);
		if (!proj) { return; }
		if (!dev.uiDebugConnected) {
			if (!(await service.confirmDeviceConnection(dev))) { return; }
			await service.backend.connectUiDebug(dev.id);
		}
		await service.backend.reloadUi(dev.id, proj.rootPath);
		a.get(INotificationService).status(`已热重载 UI: ${proj.name}`, { hideAfter: 3000 });
	}, { icon: Codicon.sync });

	reg('autolua2.device.listRemoteProjects', '查看设备已部署项目 (ADB)', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		await service.assertWorkspaceTrusted('查看设备已部署项目');
		const dev = await pickDevice(a, arg);
		if (!dev?.adbSerial) { throw new Error('该设备未关联 ADB。'); }
		const list = await service.backend.listRemoteProjects(dev.adbSerial);
		if (list.length === 0) {
			a.get(INotificationService).info(`设备 [${dev.name}] 上未发现已部署的 AutoLua2 项目。`);
			return;
		}
		const picked = await a.get(IQuickInputService).pick(
			list.map(r => ({ label: `${r.name} (v${r.version})`, description: `独立版 · ${r.packageName}`, detail: r.remotePath, entry: r })),
			{ placeHolder: `设备 [${dev.name}] 已部署项目（共 ${list.length} 个）` }
		);
		if (picked) {
			await a.get(IClipboardService).writeText(picked.entry.remotePath);
			a.get(INotificationService).info(`已复制设备路径: ${picked.entry.remotePath}`);
		}
	}, { icon: Codicon.listTree });

	reg('autolua2.device.pullConfig', '拉取设备 res/config.json', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		await service.assertWorkspaceTrusted('拉取设备配置');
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
		await service.allowUserSelectedPaths([saveUri.fsPath]);
		await service.backend.pullFile(dev.adbSerial, `${picked.entry.remotePath}/res/config.json`, saveUri.fsPath);
		a.get(INotificationService).info(`已拉取配置到: ${saveUri.fsPath}`);
	}, { icon: Codicon.cloudDownload });

	// ==================== Script Run / Debug / Deploy ====================
	reg('autolua2.script.runProject', '运行当前项目', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		await service.assertWorkspaceTrusted('运行项目脚本');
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
		const entryCode = buildLuaEntrySnippet({
			initEntry: proj.packageJson.initEntry,
			mainEntry: proj.packageJson.mainEntry,
		});
		await service.backend.runCode(dev.id, entryCode);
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
		await service.assertWorkspaceTrusted('调试项目脚本');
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
		await service.assertWorkspaceTrusted('运行 Lua 文件');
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
		await service.assertWorkspaceTrusted('运行选中 Lua 代码');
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

	reg('autolua2.script.deploy', '热推更新到独立 App (ADB)', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const proj = isDeviceArg(arg) ? await pickProject(a) : await pickProject(a, arg);
		if (!proj) { return; }
		let dev: ManagedDevice | undefined;
		if (isDeviceArg(arg)) {
			dev = service.getDeviceById(arg.id) ?? arg;
		} else {
			const adbDevices = service.getDevices().filter(d => Boolean(d.adbSerial));
			const active = service.getActiveDevice();
			if (active?.adbSerial) {
				dev = active;
			} else if (adbDevices.length === 1) {
				dev = adbDevices[0];
			} else {
				dev = await pickDevice(a);
			}
		}
		if (!dev) { return; }
		if (!dev.adbSerial) {
			throw new Error('热推更新到独立 App 需要设备关联 ADB 序列号（请通过 USB 或无线 ADB 连接）。');
		}
		const pkgId = resolveProjectPackageId(proj.packageJson);
		await service.assertWorkspaceTrusted('热推更新到独立 App');
		await a.get(IProgressService).withProgress(
			{ location: ProgressLocation.Notification, title: `正在热推 ${proj.name} → ${dev.name} (${pkgId})...` },
			async () => {
				const res = await deployStandaloneAdb(service, proj, dev!);
				a.get(INotificationService).info(`热推成功: ${proj.name} v${proj.version} → ${dev!.name} (${res.packageName}, ${res.fileCount} 文件)`);
			}
		);
	}, {
		icon: Codicon.cloudUpload,
		menu: [
			{ id: MenuId.TitleBarAdjacentCenter, group: 'autolua2', order: 3 },
			{ id: MenuId.EditorTitle, when: isLua, group: 'navigation', order: 4 },
		],
	});

	reg('autolua2.script.deployBatch', '批量热推到独立 App (ADB)', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const qp = a.get(IQuickInputService);
		const proj = await pickProject(a, arg);
		if (!proj) { return; }
		const devices = service.getDevices().filter(d => Boolean(d.adbSerial));
		if (devices.length === 0) { throw new Error('没有可用的 ADB 设备。'); }
		await service.assertWorkspaceTrusted('批量热推到独立 App');
		const pickedDevs = await qp.pick(
			devices.map(d => ({ label: d.name, description: d.adbSerial ?? 'ADB', device: d, picked: true })),
			{ canPickMany: true, placeHolder: `选择要批量热推 ${proj.name} 的 ADB 设备` }
		);
		if (!pickedDevs?.length) { return; }
		let ok = 0;
		const failed: string[] = [];
		await a.get(IProgressService).withProgress({ location: ProgressLocation.Notification, title: `批量热推 ${proj.name} (${pickedDevs.length} 台)...` }, async () => {
			await Promise.all(pickedDevs.map(async item => {
				try {
					await deployStandaloneAdb(service, proj, item.device);
					ok++;
				} catch (err) {
					failed.push(`${item.device.name}: ${err instanceof Error ? err.message : String(err)}`);
				}
			}));
		});
		if (failed.length === 0) {
			a.get(INotificationService).info(`批量热推完成：${ok}/${pickedDevs.length} 台成功。`);
		} else {
			service.logError(`批量热推部分失败:\n${failed.join('\n')}`);
			service.showLogs(false);
			a.get(INotificationService).warn(`批量热推完成：${ok} 成功，${failed.length} 失败（详见日志）。`);
		}
	}, { icon: Codicon.broadcast });

	reg('autolua2.script.runBatch', '批量运行 (已连接设备)', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		await service.assertWorkspaceTrusted('批量运行项目脚本');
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
		const entryCode = buildLuaEntrySnippet({
			initEntry: proj.packageJson.initEntry,
			mainEntry: proj.packageJson.mainEntry,
		});
		await Promise.all(picked.map(item => service.backend.runCode(item.device.id, entryCode)));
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

	reg('autolua2.colorAssistant.openOcr', '打开 OCR 测试 (MNN PP-OCRv6-tiny)', async (a, arg) => {
		await a.get(IAutoLua2WorkbenchService).openColorAssistant({
			deviceId: isDeviceArg(arg) ? arg.id : undefined,
			initialTab: 'ocr',
		});
	}, { icon: Codicon.search });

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

	reg('autolua2.nodeInspector.open', '打开节点检视器 (UiAutomator)', async (a, arg) => {
		await a.get(IAutoLua2WorkbenchService).openNodeInspector(isDeviceArg(arg) ? arg.id : undefined, false);
	}, { icon: Codicon.listTree });

	reg('autolua2.nodeInspector.captureAndOpen', '抓取并打开节点检视器', async (a, arg) => {
		await a.get(IAutoLua2WorkbenchService).openNodeInspector(isDeviceArg(arg) ? arg.id : undefined, true);
	}, { icon: Codicon.listTree });

	reg('autolua2.uiDesigner.open', '打开声明式 UI 预览 (ui.json)', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const proj = isProjectArg(arg) ? arg : service.getActiveProject();
		await service.openUiDesigner(proj?.rootPath);
	}, { icon: Codicon.layout });

	reg('autolua2.project.syncRes', '增量同步 res/ 资源到独立 App', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		const proj = isDeviceArg(arg) ? await pickProject(a) : await pickProject(a, arg);
		if (!proj) { return; }
		const dev = isDeviceArg(arg) ? (service.getDeviceById(arg.id) ?? arg) : await pickDevice(a);
		if (!dev) { return; }
		if (!dev.adbSerial) {
			throw new Error('增量同步 res/ 需要设备关联 ADB 序列号。');
		}
		const pkgId = resolveProjectPackageId(proj.packageJson);
		await service.assertWorkspaceTrusted('增量同步 res/ 资源');
		await a.get(IProgressService).withProgress(
			{ location: ProgressLocation.Notification, title: `正在增量同步 ${proj.name}/res → ${dev.name}...` },
			async () => {
				const res = await service.backend.syncIncrementalRes(dev.id, proj.rootPath, proj.name, pkgId);
				a.get(INotificationService).info(`res/ 增量同步完成 (${dev.name}): 上传 ${res.uploaded}，跳过 ${res.skipped}，删除 ${res.deleted}`);
			}
		);
	}, { icon: Codicon.sync });

	reg('autolua2.device.activateShell', '通过 ADB Shell (UID 2000) 免 Root 激活引擎', async (a, arg) => {
		const service = a.get(IAutoLua2WorkbenchService);
		await service.assertWorkspaceTrusted('通过 ADB Shell 激活引擎');
		const dev = await pickDevice(a, arg);
		if (!dev?.adbSerial) { throw new Error('免 Root ADB Shell 激活需要设备关联 ADB 序列号。'); }
		const pkg = await pickTargetPackage(a, dev);
		if (!pkg) { return; }
		const msg = await a.get(IProgressService).withProgress(
			{ location: ProgressLocation.Notification, title: `正在通过 ADB Shell 激活 ${pkg}...` },
			async () => service.backend.activateAdbShellEngine(dev.adbSerial!, pkg)
		);
		service.logInfo(`ADB Shell 激活 [${dev.name} / ${pkg}]: ${msg}`);
		a.get(INotificationService).info(msg);
	}, { icon: Codicon.terminalCmd });

	reg('autolua2.extensions.installLuaLS', '搜索安装 LuaLS 扩展 (sumneko.lua)', async a => {
		await a.get(ICommandService).executeCommand('workbench.extensions.search', 'sumneko.lua');
	}, { icon: Codicon.extensions });

	reg('autolua2.logs.show', '打开 AutoLua2 输出日志', a => {
		a.get(IAutoLua2WorkbenchService).showLogs(false);
	}, { icon: Codicon.terminal, menu: [{ id: MenuId.ViewTitle, when: viewControl, group: 'navigation', order: 2 }] });
}
