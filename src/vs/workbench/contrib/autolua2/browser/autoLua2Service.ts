/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { ICodeEditor, isCodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKey, IContextKeyService, RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogger, ILoggerService } from '../../../../platform/log/common/log.js';
import { ISecretStorageService } from '../../../../platform/secrets/common/secrets.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService, IWorkspaceTrustRequestService } from '../../../../platform/workspace/common/workspaceTrust.js';
import {
	DEFAULT_DEBUG_PORT,
	DEFAULT_DEBUG_TOKEN,
	DEFAULT_EXCLUDE_PATTERNS,
	IAutoLua2BackendService,
	IAutoLua2ScriptLogEvent,
	IAutoLua2Settings,
	IAutoLua2WorkerStateEvent,
} from '../../../../platform/autolua2/common/autolua2.js';
import {
	AleState,
	AutoLuaProject,
	ManagedDevice,
	SavedDeviceConfig,
} from '../../../../platform/autolua2/common/autolua2TypesModel.js';
import { luaQuote } from '../../../../platform/autolua2/common/luaString.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { IOutputService } from '../../../services/output/common/output.js';
import { CodeFormat, FindOrder, SavedFeatureEntry } from '../common/visionTypes.js';
import { BuildEditorInput, IBuildEditorOpenRequest } from './buildEditorInput.js';
import { ColorAssistantEditorInput, IColorAssistantOpenRequest } from './colorAssistantEditorInput.js';
import { INodeInspectorOpenRequest, NodeInspectorEditorInput } from './nodeInspectorEditorInput.js';
import { IUiDesignerOpenRequest, UiDesignerEditorInput } from './uiDesignerEditorInput.js';

export const AUTOLUA2_WORKER_RUNNING = new RawContextKey<boolean>('autolua2.workerRunning', false);
export const AUTOLUA2_WORKER_PAUSED = new RawContextKey<boolean>('autolua2.workerPaused', false);
export const AUTOLUA2_OUTPUT_CHANNEL_ID = 'autolua2.studio';
export const AUTOLUA2_LOGCAT_CHANNEL_ID = 'autolua2.logcat';

const EXTERNAL_PROJECTS_KEY = 'autolua2.externalProjects';
const ACTIVE_PROJECT_KEY = 'autolua2.activeProjectId';
const SAVED_DEVICES_KEY = 'autolua2.savedDevices';
const ACTIVE_DEVICE_KEY = 'autolua2.activeDeviceId';
const GLOBAL_FEATURES_KEY = 'autolua2.globalFeatureLibrary';
const CONFIRMED_LAN_HOSTS_KEY = 'autolua2.confirmedLanHosts';
const DEVICE_TOKEN_SECRET_PREFIX = 'autolua2.deviceToken.';

/** Re-exported default debug-service auth token from `common/autolua2.js` (single source of truth). */
export const AUTOLUA2_DEFAULT_TOKEN = DEFAULT_DEBUG_TOKEN;

/** Settings that resolve to executables / build tools; only honoured from machine-level (user/application/policy) scope. */
const MACHINE_SCOPED_PATH_KEYS = ['autolua2.adbPath', 'autolua2.engineRepoPath', 'autolua2.agentApkPath', 'autolua2.fullApkPath'] as const;
type MachineScopedPathKey = typeof MACHINE_SCOPED_PATH_KEYS[number];

export function isWorkerBusyState(state: AleState): boolean {
	return (
		state === AleState.Starting ||
		state === AleState.Running ||
		state === AleState.Pausing ||
		state === AleState.Paused ||
		state === AleState.Resuming
	);
}

export function joinFsPath(base: string, ...parts: string[]): string {
	const sep = base.includes('\\') ? '\\' : '/';
	const cleanBase = base.replace(/[\\/]+$/, '');
	const cleanParts = parts.map(p => p.replace(/^[\\/]+|[\\/]+$/g, '').replace(/[\\/]+/g, sep)).filter(Boolean);
	return cleanParts.length > 0 ? `${cleanBase}${sep}${cleanParts.join(sep)}` : cleanBase;
}

export function dirNameFsPath(filePath: string): string {
	const normalized = filePath.replace(/[\\/]+$/, '');
	const idx = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
	return idx > 0 ? normalized.slice(0, idx) : normalized;
}

export function baseNameFsPath(filePath: string): string {
	const normalized = filePath.replace(/[\\/]+$/, '');
	const idx = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
	return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export async function waitForWorkerIdle(service: IAutoLua2WorkbenchService, deviceId: string, timeoutMs = 3000): Promise<void> {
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

export interface IColorAssistantDefaults {
	readonly sim: number;
	readonly cast: string;
	readonly order: FindOrder;
	readonly customTemplate: string;
}

export interface IRemoteOcrBox {
	readonly label: string;
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
}

export interface IRemoteMatchTestRequest {
	readonly x1: number;
	readonly y1: number;
	readonly x2: number;
	readonly y2: number;
	readonly feature: string;
	readonly absFeature: string;
	readonly firstColor?: string;
	readonly sim: number;
	readonly order: number;
	readonly mode: CodeFormat;
	readonly templatePath?: string;
	readonly ocrPadPx?: number;
	readonly ocrPadRgb?: readonly [number, number, number];
	/** 为 true 时调用 MNN PP-OCRv6-tiny 极速单行 recognizeLineBytes（跳过 DBNet 检测头） */
	readonly ocrLineOnly?: boolean;
	/** 可选：直接传入画布裁剪后的 PNG Base64，在设备上离线跑真实 MNN OCR（无需画面停留在目标页） */
	readonly ocrImageBase64?: string;
}

export interface IRemoteMatchTestResult {
	readonly ok: boolean;
	readonly text: string;
	readonly ocrBoxes?: IRemoteOcrBox[];
	readonly elapsedMs?: number;
	readonly ocrEngineMode?: 'line' | 'full';
	readonly findImageHit?: { readonly x: number; readonly y: number; readonly idx?: number };
}

export const IAutoLua2WorkbenchService = createDecorator<IAutoLua2WorkbenchService>('autoLua2WorkbenchService');

export interface IAutoLua2WorkbenchService {
	readonly _serviceBrand: undefined;
	readonly backend: IAutoLua2BackendService;

	readonly onDidChange: Event<void>;
	readonly onDidChangeProjects: Event<void>;
	readonly onDidScriptLog: Event<IAutoLua2ScriptLogEvent>;
	readonly onDidWorkerStateChange: Event<IAutoLua2WorkerStateEvent>;
	readonly onDidColorAssistantRequest: Event<IColorAssistantOpenRequest>;
	readonly onDidBuildEditorRequest: Event<IBuildEditorOpenRequest>;
	readonly onDidNodeInspectorRequest: Event<INodeInspectorOpenRequest>;
	readonly onDidUiDesignerRequest: Event<IUiDesignerOpenRequest>;

	getSettings(): IAutoLua2Settings;
	getColorAssistantDefaults(): IColorAssistantDefaults;
	getAutoReloadUiOnSave(): boolean;
	getEnableBreakpoints(): boolean;

	// Security helpers
	/** Whether the current workspace is trusted (Restricted Mode off). */
	isWorkspaceTrusted(): boolean;
	/**
	 * Ensures the workspace is trusted before running host tools (Gradle / build / deploy / APK install).
	 * Asks the user to trust the workspace when needed and throws if trust is not granted.
	 */
	assertWorkspaceTrusted(action: string): Promise<void>;
	/**
	 * For devices discovered via LAN broadcast (unverified), asks the user once per host:port
	 * before the auth token is sent. Returns `true` when the connection may proceed.
	 */
	confirmDeviceConnection(device: ManagedDevice): Promise<boolean>;
	/**
	 * Grants the backend permission to access explicit paths the user just picked via an open/save dialog.
	 */
	allowUserSelectedPaths(paths: readonly string[]): Promise<void>;

	// Logging
	logInfo(msg: string): void;
	logWarn(msg: string): void;
	logError(msg: string, err?: unknown): void;
	showLogs(preserveFocus?: boolean): void;
	showLogcat(preserveFocus?: boolean): void;

	// Projects
	getProjects(): AutoLuaProject[];
	getActiveProject(): AutoLuaProject | undefined;
	getProjectForFile(filePath: string): AutoLuaProject | undefined;
	setActiveProject(projectId: string | undefined): Promise<void>;
	refreshProjects(): Promise<AutoLuaProject[]>;
	addExternalProject(dirPath: string): Promise<AutoLuaProject>;
	removeExternalProject(project: AutoLuaProject): Promise<void>;

	// Devices
	getDevices(): ManagedDevice[];
	getDeviceById(id: string): ManagedDevice | undefined;
	getActiveDevice(): ManagedDevice | undefined;
	getConnectedDevices(): ManagedDevice[];
	setActiveDevice(deviceId: string | undefined): void;
	saveDevice(config: Omit<SavedDeviceConfig, 'id' | 'createdAt'>, existingId?: string): Promise<SavedDeviceConfig>;
	removeSavedDevice(id: string): Promise<void>;
	refreshAdb(): Promise<number>;
	discoverLan(): Promise<ManagedDevice[]>;

	// Feature library
	loadFeatureLibrary(): Promise<SavedFeatureEntry[]>;
	saveFeatureEntry(entry: SavedFeatureEntry): Promise<SavedFeatureEntry[]>;
	deleteFeatureEntry(id: string): Promise<SavedFeatureEntry[]>;

	// Editor & Color Assistant helpers
	getLastLuaEditor(): ICodeEditor | undefined;
	insertCodeIntoLastEditor(code: string): Promise<{ ok: boolean; message: string }>;
	openColorAssistant(request?: IColorAssistantOpenRequest): Promise<void>;
	openBuildEditor(projectRoot?: string): Promise<void>;
	openNodeInspector(deviceId?: string, captureNow?: boolean): Promise<void>;
	openUiDesigner(projectRoot?: string): Promise<void>;
	runRemoteMatchTest(deviceId: string, req: IRemoteMatchTestRequest): Promise<IRemoteMatchTestResult>;
}

export class AutoLua2WorkbenchService extends Disposable implements IAutoLua2WorkbenchService {

	declare readonly _serviceBrand: undefined;

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange = this._onDidChange.event;

	private readonly _onDidChangeProjects = this._register(new Emitter<void>());
	readonly onDidChangeProjects = this._onDidChangeProjects.event;

	private readonly _onDidScriptLog = this._register(new Emitter<IAutoLua2ScriptLogEvent>());
	readonly onDidScriptLog = this._onDidScriptLog.event;

	private readonly _onDidWorkerStateChange = this._register(new Emitter<IAutoLua2WorkerStateEvent>());
	readonly onDidWorkerStateChange = this._onDidWorkerStateChange.event;

	private readonly _onDidColorAssistantRequest = this._register(new Emitter<IColorAssistantOpenRequest>());
	readonly onDidColorAssistantRequest = this._onDidColorAssistantRequest.event;

	private readonly _onDidBuildEditorRequest = this._register(new Emitter<IBuildEditorOpenRequest>());
	readonly onDidBuildEditorRequest = this._onDidBuildEditorRequest.event;

	private readonly _onDidNodeInspectorRequest = this._register(new Emitter<INodeInspectorOpenRequest>());
	readonly onDidNodeInspectorRequest = this._onDidNodeInspectorRequest.event;

	private readonly _onDidUiDesignerRequest = this._register(new Emitter<IUiDesignerOpenRequest>());
	readonly onDidUiDesignerRequest = this._onDidUiDesignerRequest.event;

	private readonly mainLogger: ILogger;
	private readonly logcatLogger: ILogger;
	private readonly workerRunningKey: IContextKey<boolean>;
	private readonly workerPausedKey: IContextKey<boolean>;

	private projects: AutoLuaProject[] = [];
	private devices: ManagedDevice[] = [];
	private savedDevices: SavedDeviceConfig[] = [];
	private activeProjectId: string | undefined;
	private activeDeviceId: string | undefined;
	private lastLuaEditor: ICodeEditor | undefined;
	private colorInput: ColorAssistantEditorInput | undefined;
	private buildInput: BuildEditorInput | undefined;
	private nodeInspectorInput: NodeInspectorEditorInput | undefined;
	private uiDesignerInput: UiDesignerEditorInput | undefined;
	private initialized = false;
	private readonly tokensLoaded: Promise<void>;
	private readonly confirmedLanHosts: Set<string>;
	private readonly colorInputListeners = this._register(new DisposableStore());
	private readonly buildInputListeners = this._register(new DisposableStore());
	private readonly nodeInspectorInputListeners = this._register(new DisposableStore());
	private readonly uiDesignerInputListeners = this._register(new DisposableStore());

	constructor(
		@IAutoLua2BackendService readonly backend: IAutoLua2BackendService,
		@IStorageService private readonly storageService: IStorageService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@ILoggerService loggerService: ILoggerService,
		@IWorkbenchEnvironmentService environmentService: IWorkbenchEnvironmentService,
		@IOutputService private readonly outputService: IOutputService,
		@IEditorService private readonly editorService: IEditorService,
		@IClipboardService private readonly clipboardService: IClipboardService,
		@ISecretStorageService private readonly secretStorageService: ISecretStorageService,
		@IWorkspaceTrustManagementService private readonly workspaceTrustManagementService: IWorkspaceTrustManagementService,
		@IWorkspaceTrustRequestService private readonly workspaceTrustRequestService: IWorkspaceTrustRequestService,
		@IDialogService private readonly dialogService: IDialogService,
	) {
		super();

		this.mainLogger = this._register(loggerService.createLogger(
			joinPath(environmentService.logsHome, 'autolua2-studio.log'),
			{ id: AUTOLUA2_OUTPUT_CHANNEL_ID, name: 'AutoLua2 Studio' }
		));
		this.logcatLogger = this._register(loggerService.createLogger(
			joinPath(environmentService.logsHome, 'autolua2-logcat.log'),
			{ id: AUTOLUA2_LOGCAT_CHANNEL_ID, name: 'AutoLua2 Logcat' }
		));
		this.workerRunningKey = AUTOLUA2_WORKER_RUNNING.bindTo(contextKeyService);
		this.workerPausedKey = AUTOLUA2_WORKER_PAUSED.bindTo(contextKeyService);

		this.savedDevices = this.readStoredJson<SavedDeviceConfig[]>(SAVED_DEVICES_KEY, []);
		this.confirmedLanHosts = new Set(this.readStoredJson<string[]>(CONFIRMED_LAN_HOSTS_KEY, []));
		this.tokensLoaded = this.loadDeviceTokens();
		this.activeProjectId = this.storageService.get(ACTIVE_PROJECT_KEY, StorageScope.APPLICATION);
		this.activeDeviceId = this.storageService.get(ACTIVE_DEVICE_KEY, StorageScope.APPLICATION);

		this._register(this.backend.onDidChangeDevices(devs => {
			this.devices = devs;
			this.updateContextKeys();
			this._onDidChange.fire();
		}));
		this._register(this.backend.onDidWorkerStateChange(ev => {
			this.devices = this.devices.map(d => d.id === ev.deviceId ? { ...d, workerState: ev.state } : d);
			this.updateContextKeys();
			this._onDidWorkerStateChange.fire(ev);
			this._onDidChange.fire();
		}));
		this._register(this.backend.onDidReceiveScriptLog(ev => {
			const loc = ev.entry.source ? `${ev.entry.source}${ev.entry.line > 0 ? `:${ev.entry.line}` : ''}` : '';
			const line = `[${ev.deviceName}]${loc ? ` (${loc})` : ''} ${ev.entry.message}`;
			if (ev.entry.isError || ev.entry.level >= 3) {
				this.mainLogger.error(line);
			} else if (ev.entry.level === 2) {
				this.mainLogger.warn(line);
			} else if (ev.entry.level === 0) {
				this.mainLogger.debug(line);
			} else {
				this.mainLogger.info(line);
			}
			this._onDidScriptLog.fire(ev);
		}));
		this._register(this.backend.onDidReceiveServiceLog(ev => {
			if (ev.level === 'error') {
				this.mainLogger.error(ev.message);
			} else if (ev.level === 'warn') {
				this.mainLogger.warn(ev.message);
			} else {
				this.mainLogger.info(ev.message);
			}
		}));
		this._register(this.backend.onDidReceiveLogcat(line => {
			this.logcatLogger.info(line);
		}));

		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('autolua2')) {
				void this.syncBackendConfig();
				this._onDidChange.fire();
			}
		}));
		this._register(this.workspaceContextService.onDidChangeWorkspaceFolders(() => {
			void this.refreshProjects();
		}));
		this._register(this.editorService.onDidActiveEditorChange(() => {
			this.captureActiveCodeEditor();
		}));
		this._register(this.workspaceTrustManagementService.onDidChangeTrust(trusted => {
			if (trusted) {
				void this.refreshAdb().catch(err => this.logError('工作区信任后刷新 ADB 失败', err));
			}
		}));

		void this.initialize();
	}

	private readStoredJson<T>(key: string, fallback: T): T {
		const raw = this.storageService.get(key, StorageScope.APPLICATION);
		if (!raw) {
			return fallback;
		}
		try {
			return JSON.parse(raw) as T;
		} catch {
			return fallback;
		}
	}

	private writeStoredJson(key: string, value: unknown): void {
		this.storageService.store(key, JSON.stringify(value), StorageScope.APPLICATION, StorageTarget.USER);
	}

	private static deviceTokenSecretKey(deviceId: string): string {
		return `${DEVICE_TOKEN_SECRET_PREFIX}${deviceId}`;
	}

	/** Secret storage without a persistent backend (no OS keychain) would lose tokens on restart; keep legacy plaintext then. */
	private canPersistSecrets(): boolean {
		return this.secretStorageService.type !== 'in-memory';
	}

	/** Persists saved devices WITHOUT tokens; tokens live in ISecretStorageService keyed per device id. */
	private persistSavedDevices(): void {
		const stripTokens = this.canPersistSecrets();
		this.writeStoredJson(SAVED_DEVICES_KEY, stripTokens ? this.savedDevices.map(d => ({ ...d, token: '' })) : this.savedDevices);
	}

	private async storeDeviceToken(deviceId: string, token: string): Promise<void> {
		try {
			await this.secretStorageService.set(AutoLua2WorkbenchService.deviceTokenSecretKey(deviceId), token);
		} catch (err) {
			this.logError('保存设备令牌到安全存储失败', err);
		}
	}

	private async deleteDeviceToken(deviceId: string): Promise<void> {
		try {
			await this.secretStorageService.delete(AutoLua2WorkbenchService.deviceTokenSecretKey(deviceId));
		} catch (err) {
			this.logError('从安全存储删除设备令牌失败', err);
		}
	}

	/**
	 * Loads per-device tokens from secret storage into the in-memory saved-device list.
	 * Legacy plaintext tokens found in storage are migrated into secret storage and then stripped. Never rejects.
	 */
	private async loadDeviceTokens(): Promise<void> {
		try {
			const fallbackToken = this.getSettings().defaultToken;
			let migrated = false;
			const loaded: SavedDeviceConfig[] = [];
			for (const dev of this.savedDevices) {
				const key = AutoLua2WorkbenchService.deviceTokenSecretKey(dev.id);
				let token: string | undefined;
				try {
					if (dev.token) {
						await this.secretStorageService.set(key, dev.token);
						token = dev.token;
						migrated = true;
					} else {
						token = await this.secretStorageService.get(key);
					}
				} catch (err) {
					this.logError(`读取设备令牌失败 [${dev.name}]`, err);
					token = dev.token || undefined;
				}
				loaded.push({ ...dev, token: token || fallbackToken });
			}
			// Devices added while loading (should not happen: saveDevice awaits tokensLoaded) are kept as-is.
			const loadedIds = new Set(loaded.map(d => d.id));
			this.savedDevices = [...loaded, ...this.savedDevices.filter(d => !loadedIds.has(d.id))];
			if (migrated) {
				if (this.canPersistSecrets()) {
					this.persistSavedDevices();
					this.logInfo('已将设备认证令牌迁移到系统安全存储。');
				} else {
					this.logWarn('系统安全存储不可用（in-memory），设备令牌仍以明文保存在应用存储中。');
				}
			}
		} catch (err) {
			this.logError('加载设备令牌失败', err);
		}
	}

	private captureActiveCodeEditor(): void {
		const ctrl = this.editorService.activeTextEditorControl;
		if (isCodeEditor(ctrl)) {
			const model = ctrl.getModel();
			if (model && model.uri.scheme === 'file' && model.getLanguageId() === 'lua') {
				this.lastLuaEditor = ctrl;
			}
		}
	}

	private updateContextKeys(): void {
		const dev = this.getActiveDevice();
		this.workerRunningKey.set(Boolean(dev?.connected && isWorkerBusyState(dev.workerState)));
		this.workerPausedKey.set(Boolean(dev?.connected && (dev.workerState === AleState.Paused || dev.workerState === AleState.Pausing)));
	}

	private async initialize(): Promise<void> {
		if (this.initialized) {
			return;
		}
		this.initialized = true;
		try {
			await this.tokensLoaded;
			await this.syncBackendConfig();
			await this.refreshProjects();
			await this.workspaceTrustManagementService.workspaceTrustInitialized;
			if (this.isWorkspaceTrusted()) {
				await this.refreshAdb();
			} else {
				this.logInfo('当前工作区处于受限模式，已跳过启动时自动执行 ADB 扫描。');
			}
			this.logInfo('AutoLua2 Studio 原生工作台服务已就绪。');
		} catch (err) {
			this.logError('初始化 AutoLua2 后端服务失败', err);
		}
	}

	private async syncBackendConfig(): Promise<void> {
		await this.tokensLoaded;
		await this.backend.configure(this.getSettings(), this.getActiveProject()?.rootPath, this.savedDevices);
	}

	getSettings(): IAutoLua2Settings {
		const agentApkPath = this.getMachineScopedPath('autolua2.agentApkPath');
		const fullApkPath = this.getMachineScopedPath('autolua2.fullApkPath');
		return {
			defaultPort: this.configurationService.getValue<number>('autolua2.defaultPort') ?? DEFAULT_DEBUG_PORT,
			defaultToken: this.configurationService.getValue<string>('autolua2.defaultToken') || DEFAULT_DEBUG_TOKEN,
			adbPath: this.getMachineScopedPath('autolua2.adbPath'),
			engineRepoPath: this.getMachineScopedPath('autolua2.engineRepoPath'),
			agentApkPath: agentApkPath || fullApkPath,
			fullApkPath,
			autoGrantPermissionsOnConnect: this.configurationService.getValue<boolean>('autolua2.autoGrantPermissionsOnConnect') ?? false,
			autoUpgradeAgent: this.configurationService.getValue<boolean>('autolua2.autoUpgradeAgent') ?? true,
			screenshotMethod: this.configurationService.getValue<'auto' | 'debug' | 'adb'>('autolua2.screenshotMethod') ?? 'auto',
			excludePatterns: this.configurationService.getValue<string[]>('autolua2.excludePatterns') ?? [...DEFAULT_EXCLUDE_PATTERNS],
		};
	}

	getColorAssistantDefaults(): IColorAssistantDefaults {
		return {
			sim: this.configurationService.getValue<number>('autolua2.defaultSimilarity') ?? 0.9,
			cast: this.configurationService.getValue<string>('autolua2.defaultCastColor') ?? '101010',
			order: this.configurationService.getValue<FindOrder>('autolua2.defaultFindOrder') ?? FindOrder.LEFT_RIGHT_UP_DOWN,
			customTemplate: this.configurationService.getValue<string>('autolua2.colorAssistant.customTemplate') ?? '',
		};
	}

	getAutoReloadUiOnSave(): boolean {
		return this.configurationService.getValue<boolean>('autolua2.autoReloadUiOnSave') ?? true;
	}

	getEnableBreakpoints(): boolean {
		return this.configurationService.getValue<boolean>('autolua2.enableBreakpoints') ?? true;
	}

	/**
	 * Reads an executable/build-tool path ONLY from machine-level scopes (policy > user > application > default).
	 * Workspace / folder / memory values are ignored on purpose so a cloned repository cannot
	 * make Studio spawn an arbitrary binary (defence in depth on top of `scope: MACHINE, restricted: true`).
	 */
	private getMachineScopedPath(key: MachineScopedPathKey): string {
		const inspected = this.configurationService.inspect<string>(key);
		const value = inspected.policyValue ?? inspected.userLocalValue ?? inspected.userValue ?? inspected.applicationValue ?? inspected.defaultValue;
		return typeof value === 'string' ? value.trim() : '';
	}

	isWorkspaceTrusted(): boolean {
		return this.workspaceTrustManagementService.isWorkspaceTrusted();
	}

	async assertWorkspaceTrusted(action: string): Promise<void> {
		if (this.workspaceTrustManagementService.isWorkspaceTrusted()) {
			return;
		}
		const granted = await this.workspaceTrustRequestService.requestWorkspaceTrust({
			message: `「${action}」会在本机执行构建工具 / ADB 并使用当前工作区内的文件，需要先信任此工作区。`,
		});
		if (granted !== true || !this.workspaceTrustManagementService.isWorkspaceTrusted()) {
			throw new Error(`当前工作区处于受限模式（未受信任），已阻止「${action}」。请先信任此工作区后重试。`);
		}
	}

	async confirmDeviceConnection(device: ManagedDevice): Promise<boolean> {
		if (device.origin !== 'discovered' || !device.host) {
			return true;
		}
		const hostKey = `${device.host}:${device.port}`;
		if (this.confirmedLanHosts.has(hostKey)) {
			return true;
		}
		const res = await this.dialogService.confirm({
			type: 'warning',
			message: `连接局域网发现的设备 ${hostKey}？`,
			detail: '该设备是通过局域网 UDP 广播发现的，其身份未经验证。连接时会把调试认证令牌发送给该主机。\n\n如果你不确定这是自己的设备，请取消，并通过「添加设备」手动填写 IP 地址。',
			primaryButton: '信任并连接',
		});
		if (!res.confirmed) {
			return false;
		}
		this.confirmedLanHosts.add(hostKey);
		this.writeStoredJson(CONFIRMED_LAN_HOSTS_KEY, [...this.confirmedLanHosts]);
		return true;
	}

	allowUserSelectedPaths(paths: readonly string[]): Promise<void> {
		return this.backend.allowUserSelectedPaths(paths);
	}

	logInfo(msg: string): void {
		this.mainLogger.info(msg);
	}

	logWarn(msg: string): void {
		this.mainLogger.warn(msg);
	}

	logError(msg: string, err?: unknown): void {
		const detail = err instanceof Error ? `: ${err.message}` : err ? `: ${String(err)}` : '';
		this.mainLogger.error(`${msg}${detail}`);
	}

	showLogs(preserveFocus = true): void {
		void this.outputService.showChannel(AUTOLUA2_OUTPUT_CHANNEL_ID, preserveFocus);
	}

	showLogcat(preserveFocus = true): void {
		void this.outputService.showChannel(AUTOLUA2_LOGCAT_CHANNEL_ID, preserveFocus);
	}

	getProjects(): AutoLuaProject[] {
		return this.projects;
	}

	getActiveProject(): AutoLuaProject | undefined {
		if (this.activeProjectId) {
			const found = this.projects.find(p => p.id === this.activeProjectId);
			if (found) {
				return found;
			}
		}
		return this.projects[0];
	}

	getProjectForFile(filePath: string): AutoLuaProject | undefined {
		const lower = filePath.replace(/\//g, '\\').toLowerCase();
		return this.projects
			.filter(p => {
				const root = p.rootPath.replace(/\//g, '\\').toLowerCase();
				return lower === root || lower.startsWith(`${root}\\`);
			})
			.sort((a, b) => b.rootPath.length - a.rootPath.length)[0];
	}

	async setActiveProject(projectId: string | undefined): Promise<void> {
		this.activeProjectId = projectId;
		if (projectId) {
			this.storageService.store(ACTIVE_PROJECT_KEY, projectId, StorageScope.APPLICATION, StorageTarget.USER);
		} else {
			this.storageService.remove(ACTIVE_PROJECT_KEY, StorageScope.APPLICATION);
		}
		await this.backend.setActiveProjectRoot(this.getActiveProject()?.rootPath);
		this._onDidChangeProjects.fire();
		this._onDidChange.fire();
	}

	async refreshProjects(): Promise<AutoLuaProject[]> {
		const workspaceRoots = this.workspaceContextService.getWorkspace().folders
			.filter(f => f.uri.scheme === 'file')
			.map(f => f.uri.fsPath);
		const externals = this.readStoredJson<string[]>(EXTERNAL_PROJECTS_KEY, []);
		this.projects = await this.backend.scanProjects(workspaceRoots, externals);
		if (!this.activeProjectId || !this.projects.some(p => p.id === this.activeProjectId)) {
			this.activeProjectId = this.projects[0]?.id;
		}
		await this.backend.setActiveProjectRoot(this.getActiveProject()?.rootPath);
		this._onDidChangeProjects.fire();
		this._onDidChange.fire();
		return this.projects;
	}

	async addExternalProject(dirPath: string): Promise<AutoLuaProject> {
		const loaded = await this.backend.loadProject(dirPath, 'external');
		if (!loaded) {
			throw new Error(`目录 ${dirPath} 缺少 package.json，不是有效的 AutoLua2 项目。`);
		}
		const existing = this.readStoredJson<string[]>(EXTERNAL_PROJECTS_KEY, []);
		if (!existing.some(p => p.toLowerCase() === loaded.rootPath.toLowerCase())) {
			this.writeStoredJson(EXTERNAL_PROJECTS_KEY, [...existing, loaded.rootPath]);
		}
		await this.refreshProjects();
		await this.setActiveProject(loaded.id);
		this.logInfo(`已添加项目: ${loaded.name} (${loaded.rootPath})`);
		return this.projects.find(p => p.id === loaded.id) ?? loaded;
	}

	async removeExternalProject(project: AutoLuaProject): Promise<void> {
		const existing = this.readStoredJson<string[]>(EXTERNAL_PROJECTS_KEY, []);
		const next = existing.filter(p => p.toLowerCase() !== project.rootPath.toLowerCase());
		this.writeStoredJson(EXTERNAL_PROJECTS_KEY, next);
		if (this.activeProjectId === project.id) {
			this.activeProjectId = undefined;
			this.storageService.remove(ACTIVE_PROJECT_KEY, StorageScope.APPLICATION);
		}
		await this.refreshProjects();
	}

	getDevices(): ManagedDevice[] {
		return this.devices;
	}

	getDeviceById(id: string): ManagedDevice | undefined {
		return this.devices.find(d => d.id === id);
	}

	getActiveDevice(): ManagedDevice | undefined {
		if (this.activeDeviceId) {
			const found = this.devices.find(d => d.id === this.activeDeviceId);
			if (found) {
				return found;
			}
		}
		return this.devices.find(d => d.connected) ?? this.devices[0];
	}

	getConnectedDevices(): ManagedDevice[] {
		return this.devices.filter(d => d.connected);
	}

	setActiveDevice(deviceId: string | undefined): void {
		this.activeDeviceId = deviceId;
		if (deviceId) {
			this.storageService.store(ACTIVE_DEVICE_KEY, deviceId, StorageScope.APPLICATION, StorageTarget.USER);
		} else {
			this.storageService.remove(ACTIVE_DEVICE_KEY, StorageScope.APPLICATION);
		}
		this.updateContextKeys();
		this._onDidChange.fire();
	}

	async saveDevice(config: Omit<SavedDeviceConfig, 'id' | 'createdAt'>, existingId?: string): Promise<SavedDeviceConfig> {
		await this.tokensLoaded;
		let result: SavedDeviceConfig;
		if (existingId) {
			const idx = this.savedDevices.findIndex(d => d.id === existingId);
			if (idx >= 0) {
				result = { ...this.savedDevices[idx], ...config };
				this.savedDevices = [...this.savedDevices.slice(0, idx), result, ...this.savedDevices.slice(idx + 1)];
			} else {
				result = { ...config, id: existingId, createdAt: Date.now() };
				this.savedDevices = [...this.savedDevices, result];
			}
		} else {
			result = {
				...config,
				id: `saved:${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
				createdAt: Date.now(),
			};
			this.savedDevices = [...this.savedDevices, result];
		}
		await this.storeDeviceToken(result.id, result.token);
		this.persistSavedDevices();
		this.devices = await this.backend.setSavedDevices(this.savedDevices);
		if (!this.activeDeviceId) {
			this.setActiveDevice(result.id);
		} else {
			this._onDidChange.fire();
		}
		return result;
	}

	async removeSavedDevice(id: string): Promise<void> {
		await this.tokensLoaded;
		await this.backend.disconnectDevice(id).catch(() => undefined);
		this.savedDevices = this.savedDevices.filter(d => d.id !== id);
		this.persistSavedDevices();
		await this.deleteDeviceToken(id);
		if (this.activeDeviceId === id) {
			this.activeDeviceId = undefined;
			this.storageService.remove(ACTIVE_DEVICE_KEY, StorageScope.APPLICATION);
		}
		this.devices = await this.backend.setSavedDevices(this.savedDevices);
		this._onDidChange.fire();
	}

	async refreshAdb(): Promise<number> {
		const list = await this.backend.refreshAdb();
		this.devices = await this.backend.getDevices();
		this.updateContextKeys();
		this._onDidChange.fire();
		return list.length;
	}

	async discoverLan(): Promise<ManagedDevice[]> {
		const devs = await this.backend.discoverLan(this.getSettings().defaultPort, 2500);
		this.devices = devs;
		this.updateContextKeys();
		this._onDidChange.fire();
		return devs.filter(d => d.origin === 'discovered');
	}

	private getLibraryFilePath(): string | undefined {
		const proj = this.getActiveProject();
		return proj ? joinFsPath(proj.rootPath, '.autolua2', 'features.json') : undefined;
	}

	async loadFeatureLibrary(): Promise<SavedFeatureEntry[]> {
		const filePath = this.getLibraryFilePath();
		if (filePath) {
			try {
				const raw = await this.backend.readFeatureLibrary(filePath);
				const parsed = JSON.parse(raw);
				return Array.isArray(parsed) ? (parsed as SavedFeatureEntry[]) : [];
			} catch {
				return [];
			}
		}
		return this.readStoredJson<SavedFeatureEntry[]>(GLOBAL_FEATURES_KEY, []);
	}

	private async persistFeatureLibrary(entries: SavedFeatureEntry[]): Promise<void> {
		const filePath = this.getLibraryFilePath();
		if (filePath) {
			await this.backend.writeFeatureLibrary(filePath, `${JSON.stringify(entries, null, 2)}\n`);
		} else {
			this.writeStoredJson(GLOBAL_FEATURES_KEY, entries);
		}
	}

	async saveFeatureEntry(entry: SavedFeatureEntry): Promise<SavedFeatureEntry[]> {
		const entries = await this.loadFeatureLibrary();
		const updated: SavedFeatureEntry = {
			...entry,
			id: entry.id || `feat_${Date.now()}`,
			updatedAt: Date.now(),
		};
		const idx = entries.findIndex(e => e.id === updated.id || e.name === updated.name);
		if (idx >= 0) {
			entries[idx] = updated;
		} else {
			entries.unshift(updated);
		}
		await this.persistFeatureLibrary(entries);
		return entries;
	}

	async deleteFeatureEntry(id: string): Promise<SavedFeatureEntry[]> {
		const entries = (await this.loadFeatureLibrary()).filter(e => e.id !== id);
		await this.persistFeatureLibrary(entries);
		return entries;
	}

	getLastLuaEditor(): ICodeEditor | undefined {
		const active = this.editorService.activeTextEditorControl;
		if (isCodeEditor(active) && active.hasModel()) {
			return active;
		}
		if (this.lastLuaEditor && this.lastLuaEditor.hasModel()) {
			return this.lastLuaEditor;
		}
		return undefined;
	}

	async insertCodeIntoLastEditor(code: string): Promise<{ ok: boolean; message: string }> {
		const editor = this.getLastLuaEditor();
		if (!editor || !editor.hasModel()) {
			await this.clipboardService.writeText(code);
			return { ok: false, message: '未找到活动的 Lua 编辑器，已复制到剪贴板。' };
		}
		const selections = editor.getSelections();
		if (!selections || selections.length === 0) {
			await this.clipboardService.writeText(code);
			return { ok: false, message: '编辑器无选区，已复制到剪贴板。' };
		}
		editor.pushUndoStop();
		const ok = editor.executeEdits(
			'autolua2.colorAssistant',
			selections.map(range => ({ range, text: code, forceMoveMarkers: true }))
		);
		editor.pushUndoStop();
		if (ok) {
			const fileName = baseNameFsPath(editor.getModel().uri.fsPath || editor.getModel().uri.path);
			return { ok: true, message: `已插入到 ${fileName}` };
		}
		return { ok: false, message: '插入编辑器失败' };
	}

	async openColorAssistant(request?: IColorAssistantOpenRequest): Promise<void> {
		if (!this.colorInput || this.colorInput.isDisposed()) {
			this.colorInputListeners.clear();
			this.colorInput = new ColorAssistantEditorInput();
			this.colorInputListeners.add(this.colorInput.onWillDispose(() => {
				this.colorInput = undefined;
				this.colorInputListeners.clear();
			}));
		}
		if (request) {
			this.colorInput.pendingRequest = request;
		}
		await this.editorService.openEditor(this.colorInput, { pinned: true });
		if (request) {
			this._onDidColorAssistantRequest.fire(request);
		}
	}

	async openBuildEditor(projectRoot?: string): Promise<void> {
		if (!this.buildInput || this.buildInput.isDisposed()) {
			this.buildInputListeners.clear();
			this.buildInput = new BuildEditorInput();
			this.buildInputListeners.add(this.buildInput.onWillDispose(() => {
				this.buildInput = undefined;
				this.buildInputListeners.clear();
			}));
		}
		const request: IBuildEditorOpenRequest = { projectRoot };
		this.buildInput.pendingRequest = request;
		await this.editorService.openEditor(this.buildInput, { pinned: true });
		this._onDidBuildEditorRequest.fire(request);
	}

	async openNodeInspector(deviceId?: string, captureNow?: boolean): Promise<void> {
		if (!this.nodeInspectorInput || this.nodeInspectorInput.isDisposed()) {
			this.nodeInspectorInputListeners.clear();
			this.nodeInspectorInput = new NodeInspectorEditorInput();
			this.nodeInspectorInputListeners.add(this.nodeInspectorInput.onWillDispose(() => {
				this.nodeInspectorInput = undefined;
				this.nodeInspectorInputListeners.clear();
			}));
		}
		const request: INodeInspectorOpenRequest = { deviceId, captureNow };
		this.nodeInspectorInput.pendingRequest = request;
		await this.editorService.openEditor(this.nodeInspectorInput, { pinned: true });
		this._onDidNodeInspectorRequest.fire(request);
	}

	async openUiDesigner(projectRoot?: string): Promise<void> {
		if (!this.uiDesignerInput || this.uiDesignerInput.isDisposed()) {
			this.uiDesignerInputListeners.clear();
			this.uiDesignerInput = new UiDesignerEditorInput();
			this.uiDesignerInputListeners.add(this.uiDesignerInput.onWillDispose(() => {
				this.uiDesignerInput = undefined;
				this.uiDesignerInputListeners.clear();
			}));
		}
		const request: IUiDesignerOpenRequest = { projectRoot };
		this.uiDesignerInput.pendingRequest = request;
		await this.editorService.openEditor(this.uiDesignerInput, { pinned: true });
		this._onDidUiDesignerRequest.fire(request);
	}

	async runRemoteMatchTest(deviceId: string, req: IRemoteMatchTestRequest): Promise<IRemoteMatchTestResult> {
		const dev = this.getDeviceById(deviceId);
		if (!dev || !dev.connected) {
			return { ok: false, text: '真机测试需要先连接到设备的 TCP 调试服务。' };
		}
		const state = await this.backend.getWorkerState(deviceId);
		if (state !== AleState.Idle) {
			return { ok: false, text: '设备当前正在运行脚本，请先停止脚本后再执行真机图色测试。' };
		}
		const tag = `__AL2_VT_${Date.now()}__`;
		let lua: string;
		let timeoutMs = 6000;
		if (req.mode === 'autolua2-ocr' || req.mode === 'autolua2-ocr-line') {
			timeoutMs = 15000;
			const lineOnly = Boolean(req.ocrLineOnly || req.mode === 'autolua2-ocr-line');
			const padPx = Math.max(0, Math.round(req.ocrPadPx ?? 0));
			const [pr, pg, pb] = req.ocrPadRgb ?? [-1, -1, -1];
			const inlineB64 = (req.ocrImageBase64 ?? '').replace(/\s+/g, '');

			const invokeLines = lineOnly
				? [
					`local _t0 = tickCount()`,
					`local _okl, _rl = pcall(function() return Ocr:recognizeLineBytes(_b) end)`,
					`if _okl and _rl then _raw = _rl; _usedMode = "line" else local _okb, _rb = pcall(function() return Ocr:recognizeBytes(_b, ${padPx > 0 ? padPx : 16}, ${pr}, ${pg}, ${pb}) end); if _okb and _rb then _raw = _rb end end`,
					`local _dt = tickCount() - _t0`,
				]
				: [
					`local _t0 = tickCount()`,
					`local _okb, _rb = pcall(function() return Ocr:recognizeBytes(_b, ${padPx}, ${pr}, ${pg}, ${pb}) end)`,
					`if _okb and _rb then _raw = _rb end`,
					`local _dt = tickCount() - _t0`,
				];

			if (inlineB64.length > 0) {
				// 从 Studio 画布直接传入 PNG Base64 字节，在设备端用真实 MNN PP-OCRv6-tiny 推理
				lua = [
					`if not Ocr or not Ocr:isReady() then print("${tag}:ERROR:OCR 未就绪（请确认已安装新版 MNN Agent 或开启 includeOcr）") return end`,
					`local _b64 = ${luaQuote(inlineB64)}`,
					`local _map = {}; local _abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"`,
					`for _i = 1, 64 do _map[_abc:byte(_i)] = _i - 1 end`,
					`local _out = {}; local _buf, _bits = 0, 0`,
					`for _i = 1, #_b64 do local _v = _map[_b64:byte(_i)]; if _v then _buf = (_buf << 6) | _v; _bits = _bits + 6; if _bits >= 8 then _bits = _bits - 8; _out[#_out + 1] = string.char((_buf >> _bits) & 255) end end end`,
					`local _b = table.concat(_out)`,
					`if #_b == 0 then print("${tag}:ERROR:画布图片解码为空") return end`,
					`local _raw; local _usedMode = "full"`,
					...invokeLines,
					`print("${tag}:OCR:" .. _usedMode .. ":" .. tostring(_dt) .. ":" .. tostring(_raw or "[]"))`,
				].join('\n');
			} else {
				const isFull = req.x1 === 0 && req.y1 === 0 && req.x2 === 0 && req.y2 === 0;
				const sx1 = isFull ? -1 : req.x1;
				const sy1 = isFull ? -1 : req.y1;
				const sx2 = isFull ? -1 : req.x2 + 1;
				const sy2 = isFull ? -1 : req.y2 + 1;
				lua = [
					`if not Ocr or not Ocr:isReady() then print("${tag}:ERROR:OCR 未就绪（请确认已安装新版 MNN Agent 或开启 includeOcr）") return end`,
					`if isChangeDirection() then resetScreen(0, 0) end`,
					`updateScreen()`,
					`local _p = Ocr:getCacheDir() .. "/_al2_ocr_test.png"`,
					`local _ok, _err = saveScreen(${sx1}, ${sy1}, ${sx2}, ${sy2}, _p, "png")`,
					`if not _ok then _p = "/data/local/tmp/_al2_ocr_test.png"; _ok, _err = saveScreen(${sx1}, ${sy1}, ${sx2}, ${sy2}, _p, "png") end`,
					`if not _ok then print("${tag}:ERROR:saveScreen 失败: " .. tostring(_err)) return end`,
					`local _raw; local _usedMode = "full"; local _dt = 0`,
					`local _f = io.open(_p, "rb")`,
					`if _f then local _b = _f:read("*a"); _f:close(); if _b and #_b > 0 then`,
					...invokeLines,
					`end end`,
					`if not _raw then local _t0 = tickCount(); pcall(os.execute, "chmod 644 '" .. _p .. "'"); _raw = Ocr:recognizeFile(_p, ${padPx}, ${pr}, ${pg}, ${pb}); _dt = tickCount() - _t0 end`,
					`pcall(os.remove, _p)`,
					`print("${tag}:OCR:" .. _usedMode .. ":" .. tostring(_dt) .. ":" .. tostring(_raw or "[]"))`,
				].join('\n');
			}
		} else if (req.mode === 'autolua2-findImage') {
			const tpl = (req.templatePath ?? '').trim();
			if (!tpl) {
				return { ok: false, text: '请先裁图保存或填写项目 res/ 内的模板图片文件名。' };
			}
			timeoutMs = 10000;
			lua = `if isChangeDirection() then resetScreen(0, 0) end\nupdateScreen()\nlocal x, y, idx = findImage(${req.x1}, ${req.y1}, ${req.x2}, ${req.y2}, ${luaQuote(tpl)}, ${req.sim}, ${req.order})\nprint("${tag}:IMG:" .. tostring(x) .. "," .. tostring(y) .. "," .. tostring(idx or 0))`;
		} else if (req.mode === 'autolua2-isFeature') {
			lua = `if isChangeDirection() then resetScreen(0, 0) end\nupdateScreen()\nlocal ok = isFeature(${luaQuote(req.absFeature)}, ${req.sim})\nprint("${tag}:" .. (ok and "MATCHED" or "NOT_FOUND"))`;
		} else if (req.mode === 'autolua2-isColor' && req.firstColor) {
			lua = `if isChangeDirection() then resetScreen(0, 0) end\nupdateScreen()\nlocal ok = isColor(${req.x1}, ${req.y1}, ${luaQuote(req.firstColor)}, ${req.sim})\nprint("${tag}:" .. (ok and "MATCHED" or "NOT_FOUND"))`;
		} else if (req.mode === 'autolua2-findColor' && req.firstColor) {
			lua = `if isChangeDirection() then resetScreen(0, 0) end\nupdateScreen()\nlocal x, y = findColor(${req.x1}, ${req.y1}, ${req.x2}, ${req.y2}, ${luaQuote(req.firstColor)}, ${req.sim}, ${req.order})\nprint("${tag}:" .. tostring(x) .. "," .. tostring(y))`;
		} else {
			lua = `if isChangeDirection() then resetScreen(0, 0) end\nupdateScreen()\nlocal x, y = findFeature(${req.x1}, ${req.y1}, ${req.x2}, ${req.y2}, ${luaQuote(req.feature)}, ${req.sim}, ${req.order})\nprint("${tag}:" .. tostring(x) .. "," .. tostring(y))`;
		}

		const resultText = await new Promise<string>(resolve => {
			const timer = setTimeout(() => {
				sub.dispose();
				resolve(`等待真机测试结果超时 (${Math.round(timeoutMs / 1000)}s)`);
			}, timeoutMs);
			const sub = this.onDidScriptLog(ev => {
				if (ev.deviceId !== deviceId) {
					return;
				}
				const idx = ev.entry.message.indexOf(`${tag}:`);
				if (idx >= 0) {
					clearTimeout(timer);
					sub.dispose();
					resolve(ev.entry.message.slice(idx + tag.length + 1).trim());
				} else if (ev.entry.isError) {
					clearTimeout(timer);
					sub.dispose();
					resolve(`ERROR: ${ev.entry.message}`);
				}
			});
			void this.backend.runCode(deviceId, lua, { transient: true }).catch(err => {
				clearTimeout(timer);
				sub.dispose();
				resolve(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
			});
		});

		if (resultText.startsWith('OCR:')) {
			let rest = resultText.slice(4);
			let elapsedMs: number | undefined;
			let ocrEngineMode: 'line' | 'full' = 'full';
			const metaMatch = rest.match(/^(line|full):(\d+):([\s\S]*)$/);
			if (metaMatch) {
				ocrEngineMode = metaMatch[1] as 'line' | 'full';
				elapsedMs = Number.parseInt(metaMatch[2], 10);
				rest = metaMatch[3];
			}
			try {
				const arr = JSON.parse(rest);
				const boxes: IRemoteOcrBox[] = Array.isArray(arr)
					? arr
						.filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object'))
						.map(b => ({
							label: String(b.label ?? ''),
							x: Number(b.x ?? 0),
							y: Number(b.y ?? 0),
							w: Number(b.w ?? 0),
							h: Number(b.h ?? 0),
						}))
					: [];
				const joined = boxes.map(b => b.label).filter(Boolean).join(' | ');
				const modeTag = ocrEngineMode === 'line' ? '单行' : 'det+rec';
				const timeTag = elapsedMs !== undefined ? ` · ${elapsedMs}ms` : '';
				return {
					ok: true,
					text: `[${dev.name}] OCR(${modeTag}${timeTag}) 识别 ${boxes.length} 段${joined ? `: ${joined}` : '（无文字）'}`,
					ocrBoxes: boxes,
					elapsedMs,
					ocrEngineMode,
				};
			} catch (err) {
				return { ok: false, text: `[${dev.name}] OCR JSON 解析失败: ${err instanceof Error ? err.message : String(err)}` };
			}
		}

		if (resultText.startsWith('IMG:')) {
			const parts = resultText.slice(4).split(',').map(s => Number.parseInt(s.trim(), 10));
			const [hx, hy, idx] = parts;
			if (Number.isFinite(hx) && Number.isFinite(hy) && hx >= 0 && hy >= 0) {
				return {
					ok: true,
					text: `[${dev.name}] 找图命中 (${hx}, ${hy})${Number.isFinite(idx) && idx > 0 ? ` · #${idx}` : ''}`,
					findImageHit: { x: hx, y: hy, idx: Number.isFinite(idx) ? idx : undefined },
				};
			}
			return { ok: false, text: `[${dev.name}] 找图未命中 (-1, -1)` };
		}

		const ok = !resultText.startsWith('ERROR:') && !resultText.startsWith('等待');
		return { ok, text: `[${dev.name}] ${resultText}` };
	}

	override dispose(): void {
		this.colorInput?.dispose();
		this.buildInput?.dispose();
		this.nodeInspectorInput?.dispose();
		this.uiDesignerInput?.dispose();
		super.dispose();
	}
}

registerSingleton(IAutoLua2WorkbenchService, AutoLua2WorkbenchService, InstantiationType.Eager);

export function toFileUri(fsPath: string): URI {
	return URI.file(fsPath);
}
