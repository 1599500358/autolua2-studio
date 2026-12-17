/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../base/common/event.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';
import {
	AdbDeviceInfo,
	AleState,
	AutoLuaPackageJson,
	AutoLuaProject,
	LogEntry,
	ManagedDevice,
	ProjectTemplateKind,
	ProjectValidationIssue,
	RemoteProjectEntry,
	SavedDeviceConfig,
	StandaloneLaunchMode,
	UiNodeInfo,
} from './autolua2TypesModel.js';

export const AUTOLUA2_CHANNEL_NAME = 'autolua2';
export const IAutoLua2BackendService = createDecorator<IAutoLua2BackendService>('autoLua2BackendService');

export const AGENT_APP_PACKAGE = 'com.autolua.autolua2';
export const STANDALONE_PKG_PREFIX = 'com.autolua.standalone.';

export const ANDROID_APP_ID_REGEX = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;

export function toStandalonePackageId(projectName: string): string {
	const cleaned = projectName
		.toLowerCase()
		.replace(/[^a-z0-9_]/g, '_')
		.replace(/_+/g, '_')
		.replace(/^_+|_+$/g, '');
	if (!cleaned) {
		return 'com.autolua.standalone.app';
	}
	return `${STANDALONE_PKG_PREFIX}${/^[0-9]/.test(cleaned) ? `p_${cleaned}` : cleaned}`;
}

export function resolveProjectPackageId(pkg: Pick<AutoLuaPackageJson, 'name' | 'android'>): string {
	const custom = pkg.android?.applicationId?.trim();
	return custom || toStandalonePackageId(pkg.name || 'app');
}

export const DEFAULT_EXCLUDE_PATTERNS: readonly string[] = [
	'.git',
	'.github',
	'.vscode',
	'.autolua2',
	'.DS_Store',
	'node_modules',
	'build',
	'dist',
	'types',
	'.luarc.json',
	'README.md',
	'*.zip',
	'*.apk',
];

export interface IAutoLua2Settings {
	readonly defaultPort: number;
	readonly defaultToken: string;
	readonly adbPath: string;
	readonly engineRepoPath: string;
	readonly agentApkPath: string;
	readonly fullApkPath?: string;
	readonly autoGrantPermissionsOnConnect?: boolean;
	readonly autoUpgradeAgent?: boolean;
	readonly screenshotMethod: 'auto' | 'debug' | 'adb';
	readonly excludePatterns: readonly string[];
}

export interface IAutoLua2ServiceLogEvent {
	readonly level: 'info' | 'warn' | 'error';
	readonly message: string;
}

export interface IAutoLua2ScriptLogEvent {
	readonly deviceId: string;
	readonly deviceName: string;
	readonly entry: LogEntry;
}

export interface IAutoLua2WorkerStateEvent {
	readonly deviceId: string;
	readonly state: AleState;
}

export interface IAutoLua2DebugInterceptEvent {
	readonly deviceId: string;
	readonly requestId: number;
	readonly path: string;
}

export interface IAutoLua2DirEntry {
	readonly name: string;
	readonly fullPath: string;
	readonly isDir: boolean;
}

export interface IAutoLua2ScreenshotOptions {
	readonly format?: 'png' | 'jpeg';
	readonly quality?: number;
	readonly maxWidth?: number;
	readonly preferDebug?: boolean;
}

export interface IAutoLua2ScreenshotResult {
	readonly pngBase64: string;
	readonly mimeType?: 'image/png' | 'image/jpeg';
	readonly method: 'debug' | 'adb';
	readonly bytes: number;
	readonly width?: number;
	readonly height?: number;
}

export interface IAutoLua2ConnectProgressEvent {
	readonly deviceId: string;
	readonly message: string;
}

export interface IAutoLua2EnsureConnectedOptions {
	readonly useAdbForward?: boolean;
	readonly apkPath?: string;
	readonly projectRoot?: string;
}

export interface IAutoLua2ConnectResult {
	readonly device: ManagedDevice;
	readonly installedNow: boolean;
	readonly upgradedNow?: boolean;
	readonly missingOverlay: boolean;
	readonly cancelled?: boolean;
}

export interface IAutoLua2RunCodeOptions {
	readonly transient?: boolean;
	readonly debugBootstrap?: string;
}

export interface IAutoLua2BuildSigning {
	readonly keystorePath?: string;
	readonly keystorePassword?: string;
	readonly keyAlias?: string;
	readonly keyPassword?: string;
	readonly certPemPath?: string;
	readonly privateKeyPemPath?: string;
}

export interface IAutoLua2TemplateInfo {
	readonly id: string;
	readonly abi: string;
	readonly abis: readonly string[];
	readonly includeOcr: boolean;
	readonly variant: 'debug' | 'release';
	readonly bytes: number;
	readonly file: string;
	readonly fullPath: string;
}

export interface IAutoLua2BuildRequest {
	readonly projectRoot: string;
	readonly engineRepoPath?: string;
	readonly mode?: 'auto' | 'template' | 'gradle';
	readonly release: boolean;
	readonly offline: boolean;
	readonly appName?: string;
	readonly applicationId?: string;
	readonly versionName?: string;
	readonly versionCode?: number;
	readonly abis?: readonly string[];
	readonly includeOcr?: boolean;
	readonly launchMode?: StandaloneLaunchMode;
	readonly icon?: string;
	readonly splash?: string;
	readonly floatIcon?: string;
	readonly preserveConfigPaths?: readonly string[];
	readonly bytecode?: boolean;
	readonly encrypt?: boolean;
	readonly signing?: IAutoLua2BuildSigning;
}

export interface IAutoLua2BuildEvent {
	readonly type: 'start' | 'stdout' | 'stderr' | 'done' | 'error';
	readonly line?: string;
	readonly exitCode?: number;
	readonly apkPath?: string;
	readonly command?: string;
	readonly message?: string;
}

export interface IAutoLua2UiDumpResult {
	readonly root: UiNodeInfo | null;
	readonly xml: string;
	readonly pngBase64: string;
	readonly mimeType?: 'image/png' | 'image/jpeg';
	readonly method: 'debug' | 'adb';
}

export const ERR_AGENT_APK_NOT_FOUND = 'AGENT_APK_NOT_FOUND';

export interface IAutoLua2BackendService {
	readonly _serviceBrand: undefined;

	readonly onDidChangeDevices: Event<ManagedDevice[]>;
	readonly onDidWorkerStateChange: Event<IAutoLua2WorkerStateEvent>;
	readonly onDidReceiveScriptLog: Event<IAutoLua2ScriptLogEvent>;
	readonly onDidReceiveServiceLog: Event<IAutoLua2ServiceLogEvent>;
	readonly onDidReceiveLogcat: Event<string>;
	readonly onDidReceiveDebugIntercept: Event<IAutoLua2DebugInterceptEvent>;
	readonly onDidConnectProgress: Event<IAutoLua2ConnectProgressEvent>;
	readonly onDidBuildEvent: Event<IAutoLua2BuildEvent>;

	configure(settings: IAutoLua2Settings, activeProjectRoot: string | undefined, savedDevices: SavedDeviceConfig[]): Promise<void>;
	setActiveProjectRoot(rootPath: string | undefined): Promise<void>;
	setSavedDevices(savedDevices: SavedDeviceConfig[]): Promise<ManagedDevice[]>;

	// Path & environment helpers
	getDefaultDocumentsDir(): Promise<string>;
	resolveEngineRepoPath(projectRoot?: string): Promise<string | undefined>;
	resolveAgentApkPath(projectRoot?: string): Promise<string | undefined>;
	getStandalonePackageId(projectName: string): Promise<string>;

	// Projects
	scanProjects(workspaceRoots: string[], externalPaths: string[]): Promise<AutoLuaProject[]>;
	loadProject(dirPath: string, source: 'workspace' | 'external'): Promise<AutoLuaProject | undefined>;
	createProject(parentDir: string, kind: ProjectTemplateKind, name: string, version: string, description: string): Promise<string>;
	updatePackageMeta(rootPath: string, patch: Partial<Pick<AutoLuaPackageJson, 'name' | 'version' | 'description'>>): Promise<void>;
	updatePackageJson(rootPath: string, fullPkg: AutoLuaPackageJson): Promise<void>;
	bumpVersion(rootPath: string, currentVersion: string): Promise<string>;
	validateProject(rootPath: string): Promise<{ issues: ProjectValidationIssue[]; zipSize: number; fileCount: number }>;
	exportZip(rootPath: string, projectName: string, projectVersion: string, destZipPath: string): Promise<{ fileCount: number; bytes: number; stamp: string }>;
	installLuaTypes(rootPath: string): Promise<string>;
	readDirectory(dirPath: string): Promise<IAutoLua2DirEntry[]>;
	createLuaFile(rootPath: string, relativePath: string): Promise<string>;
	readTextFile(filePath: string): Promise<string>;
	writeTextFile(filePath: string, content: string): Promise<void>;
	fileExists(filePath: string): Promise<boolean>;

	// Feature library & image files
	readFeatureLibrary(filePath: string): Promise<string>;
	writeFeatureLibrary(filePath: string, jsonText: string): Promise<void>;
	savePngBase64(destPath: string, base64Data: string): Promise<void>;
	readFileBase64(filePath: string): Promise<string>;

	// Devices & ADB
	getDevices(): Promise<ManagedDevice[]>;
	refreshAdb(): Promise<AdbDeviceInfo[]>;
	discoverLan(port?: number, timeoutMs?: number): Promise<ManagedDevice[]>;
	connectWirelessAdb(address: string): Promise<string>;
	inspectAdbDevice(serial: string): Promise<AdbDeviceInfo>;
	getAdbDeviceState(serial: string): Promise<string>;
	isPackageInstalled(serial: string, packageName: string): Promise<boolean>;
	hasOverlayPermission(serial: string, packageName: string): Promise<boolean>;
	connectDevice(deviceId: string, options?: { useAdbForward?: boolean; host?: string; port?: number; token?: string; timeoutMs?: number; quiet?: boolean }): Promise<ManagedDevice>;
	ensureConnected(deviceId: string, options?: IAutoLua2EnsureConnectedOptions): Promise<IAutoLua2ConnectResult>;
	cancelAutoConnect(deviceId: string): Promise<void>;
	disconnectDevice(deviceId: string): Promise<void>;
	connectUiDebug(deviceId: string): Promise<void>;
	disconnectUiDebug(deviceId: string): Promise<void>;
	reloadUi(deviceId: string, projectRoot: string, changedFile?: string): Promise<void>;

	// Script control
	runCode(deviceId: string, code: string, options?: IAutoLua2RunCodeOptions): Promise<void>;
	stopScript(deviceId: string): Promise<void>;
	pauseScript(deviceId: string): Promise<void>;
	resumeScript(deviceId: string): Promise<void>;
	getWorkerState(deviceId: string): Promise<AleState>;
	setDebugInterceptEnabled(deviceId: string, enabled: boolean): Promise<void>;
	replyDebugIntercept(deviceId: string, requestId: number, replyText: string): Promise<void>;

	// Deploy & standalone build
	deployViaAdb(deviceId: string, rootPath: string, projectName: string, projectVersion: string, packageName: string, preservePaths?: readonly string[]): Promise<{ remotePath: string; fileCount: number; packageName: string }>;
	syncIncrementalRes(deviceId: string, rootPath: string, projectName: string, packageName: string): Promise<{ uploaded: number; skipped: number; deleted: number }>;
	listStandaloneTemplates(engineRepoPath?: string): Promise<IAutoLua2TemplateInfo[]>;
	hasLuacBinary(): Promise<boolean>;
	startGradleBuild(req: IAutoLua2BuildRequest): Promise<void>;
	cancelGradleBuild(): Promise<void>;
	isBuildRunning(): Promise<boolean>;

	// ADB utilities & vision capture
	captureScreenshot(deviceId: string, options?: IAutoLua2ScreenshotOptions): Promise<IAutoLua2ScreenshotResult>;
	dumpUiHierarchy(deviceId: string): Promise<IAutoLua2UiDumpResult>;
	remoteTap(deviceId: string, x: number, y: number): Promise<string>;
	remoteSwipe(deviceId: string, x1: number, y1: number, x2: number, y2: number, durationMs?: number): Promise<string>;
	remoteKey(deviceId: string, keyCode: number): Promise<string>;
	activateAdbShellEngine(serial: string, packageName?: string): Promise<string>;
	launchApp(serial: string, packageName: string, uiOnly: boolean, autoStartDebug?: boolean): Promise<string>;
	grantPermissions(serial: string, packageName: string): Promise<string[]>;
	installApk(serial: string, apkPath: string): Promise<string>;
	listRemoteProjects(serial: string): Promise<RemoteProjectEntry[]>;
	pullFile(serial: string, remotePath: string, localPath: string): Promise<void>;
	getActiveLogcatSerial(): Promise<string | undefined>;
	toggleLogcat(serial: string): Promise<{ started: boolean }>;
}
