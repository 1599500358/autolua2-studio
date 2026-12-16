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
} from './autolua2TypesModel.js';

export const AUTOLUA2_CHANNEL_NAME = 'autolua2';
export const IAutoLua2BackendService = createDecorator<IAutoLua2BackendService>('autoLua2BackendService');

export const FULL_APP_PACKAGE = 'com.autolua.autolua2';
export const STANDALONE_PKG_PREFIX = 'com.autolua.standalone.';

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
	readonly fullApkPath: string;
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

export interface IAutoLua2ScreenshotResult {
	readonly pngBase64: string;
	readonly method: 'debug' | 'adb';
	readonly bytes: number;
}

export interface IAutoLua2BackendService {
	readonly _serviceBrand: undefined;

	readonly onDidChangeDevices: Event<ManagedDevice[]>;
	readonly onDidWorkerStateChange: Event<IAutoLua2WorkerStateEvent>;
	readonly onDidReceiveScriptLog: Event<IAutoLua2ScriptLogEvent>;
	readonly onDidReceiveServiceLog: Event<IAutoLua2ServiceLogEvent>;
	readonly onDidReceiveLogcat: Event<string>;
	readonly onDidReceiveDebugIntercept: Event<IAutoLua2DebugInterceptEvent>;

	configure(settings: IAutoLua2Settings, activeProjectRoot: string | undefined, savedDevices: SavedDeviceConfig[]): Promise<void>;
	setActiveProjectRoot(rootPath: string | undefined): Promise<void>;
	setSavedDevices(savedDevices: SavedDeviceConfig[]): Promise<ManagedDevice[]>;

	// Path & environment helpers
	getDefaultDocumentsDir(): Promise<string>;
	resolveEngineRepoPath(projectRoot?: string): Promise<string | undefined>;
	resolveFullApkPath(projectRoot?: string): Promise<string | undefined>;
	getStandalonePackageId(projectName: string): Promise<string>;

	// Projects
	scanProjects(workspaceRoots: string[], externalPaths: string[]): Promise<AutoLuaProject[]>;
	loadProject(dirPath: string, source: 'workspace' | 'external'): Promise<AutoLuaProject | undefined>;
	createProject(parentDir: string, kind: ProjectTemplateKind, name: string, version: string, description: string): Promise<string>;
	updatePackageMeta(rootPath: string, patch: Partial<Pick<AutoLuaPackageJson, 'name' | 'version' | 'description'>>): Promise<void>;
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
	ensureConnected(deviceId: string): Promise<ManagedDevice>;
	disconnectDevice(deviceId: string): Promise<void>;
	connectUiDebug(deviceId: string): Promise<void>;
	disconnectUiDebug(deviceId: string): Promise<void>;
	reloadUi(deviceId: string, projectRoot: string, changedFile?: string): Promise<void>;

	// Script control
	runCode(deviceId: string, code: string): Promise<void>;
	stopScript(deviceId: string): Promise<void>;
	pauseScript(deviceId: string): Promise<void>;
	resumeScript(deviceId: string): Promise<void>;
	getWorkerState(deviceId: string): Promise<AleState>;
	setDebugInterceptEnabled(deviceId: string, enabled: boolean): Promise<void>;
	replyDebugIntercept(deviceId: string, requestId: number, replyText: string): Promise<void>;

	// Deploy
	deployViaHttp(deviceId: string, rootPath: string, projectName: string, projectVersion: string): Promise<{ bytes: number; files: number }>;
	deployViaAdb(deviceId: string, rootPath: string, projectName: string, projectVersion: string, target: 'full' | 'standalone', customPackageName?: string): Promise<{ remotePath: string; fileCount: number; packageName: string }>;

	// ADB utilities & vision capture
	captureScreenshot(deviceId: string): Promise<IAutoLua2ScreenshotResult>;
	remoteTap(deviceId: string, x: number, y: number): Promise<string>;
	launchApp(serial: string, packageName: string, uiOnly: boolean, autoStartDebug?: boolean): Promise<string>;
	grantPermissions(serial: string, packageName: string): Promise<string[]>;
	installApk(serial: string, apkPath: string): Promise<string>;
	listRemoteProjects(serial: string): Promise<RemoteProjectEntry[]>;
	pullFile(serial: string, remotePath: string, localPath: string): Promise<void>;
	getActiveLogcatSerial(): Promise<string | undefined>;
	toggleLogcat(serial: string): Promise<{ started: boolean }>;
}
