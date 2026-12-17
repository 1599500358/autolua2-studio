/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as fsSync from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Emitter } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import {
	AGENT_APP_PACKAGE,
	DEFAULT_EXCLUDE_PATTERNS,
	ERR_AGENT_APK_NOT_FOUND,
	IAutoLua2BackendService,
	IAutoLua2BuildEvent,
	IAutoLua2BuildRequest,
	IAutoLua2ConnectProgressEvent,
	IAutoLua2ConnectResult,
	IAutoLua2DebugInterceptEvent,
	IAutoLua2DirEntry,
	IAutoLua2EnsureConnectedOptions,
	IAutoLua2RunCodeOptions,
	IAutoLua2ScreenshotOptions,
	IAutoLua2ScreenshotResult,
	IAutoLua2ScriptLogEvent,
	IAutoLua2ServiceLogEvent,
	IAutoLua2Settings,
	IAutoLua2TemplateInfo,
	IAutoLua2UiDumpResult,
	IAutoLua2WorkerStateEvent,
} from '../common/autolua2.js';
import { AUTOLUA2_LUA_TYPES_DTS } from '../common/autolua2Types.js';
import {
	AdbDeviceInfo,
	AleState,
	AutoLuaPackageJson,
	AutoLuaProject,
	LogEntry,
	ManagedDevice,
	ProjectTemplateKind,
	RemoteProjectEntry,
	SavedDeviceConfig,
	UiNodeInfo,
	formatAleState,
} from '../common/autolua2TypesModel.js';
import { DBG_RESOURCE_PREFIX } from '../common/luaDebugHook.js';
import { AdbManager } from './adbManager.js';
import { findMatchingTemplate, listAvailableTemplates, repackageStandaloneApk, resolveBundledAgent } from './apkRepackager.js';
import { AuthError, AutoLuaDebugClient } from './debugClient.js';
import { DiscoveredDevice, discoverLanDevices } from './discovery.js';
import { GradleRunner } from './gradleRunner.js';
import { findLuacBinary } from './luaCrypto.js';
import {
	bumpPatchVersion,
	createProjectOnDisk,
	discoverProjectsUnder,
	loadProjectFromDir,
	toStandalonePackageId,
	validateProject,
} from './projectCore.js';
import { CodeType } from './proto.js';
import { AutoLuaUiDebugClient } from './uiDebugClient.js';
import { packageProjectToZip } from './zip.js';

interface ActiveSession {
	deviceId: string;
	client: AutoLuaDebugClient;
	host: string;
	port: number;
	forwardedLocalPort?: number;
	adbSerial?: string;
}

const IGNORED_TREE_NAMES = new Set(['.git', 'node_modules', 'dist', 'build', '.DS_Store', '.autolua2']);

function isAuthFailureError(err: unknown): boolean {
	if (err instanceof AuthError) {
		return true;
	}
	const msg = err instanceof Error ? err.message : String(err);
	return msg.includes('调试认证失败');
}

export class AutoLua2BackendService extends Disposable implements IAutoLua2BackendService {

	declare readonly _serviceBrand: undefined;

	private readonly _onDidChangeDevices = this._register(new Emitter<ManagedDevice[]>());
	readonly onDidChangeDevices = this._onDidChangeDevices.event;

	private readonly _onDidWorkerStateChange = this._register(new Emitter<IAutoLua2WorkerStateEvent>());
	readonly onDidWorkerStateChange = this._onDidWorkerStateChange.event;

	private readonly _onDidReceiveScriptLog = this._register(new Emitter<IAutoLua2ScriptLogEvent>());
	readonly onDidReceiveScriptLog = this._onDidReceiveScriptLog.event;

	private readonly _onDidReceiveServiceLog = this._register(new Emitter<IAutoLua2ServiceLogEvent>());
	readonly onDidReceiveServiceLog = this._onDidReceiveServiceLog.event;

	private readonly _onDidReceiveLogcat = this._register(new Emitter<string>());
	readonly onDidReceiveLogcat = this._onDidReceiveLogcat.event;

	private readonly _onDidReceiveDebugIntercept = this._register(new Emitter<IAutoLua2DebugInterceptEvent>());
	readonly onDidReceiveDebugIntercept = this._onDidReceiveDebugIntercept.event;

	private readonly _onDidConnectProgress = this._register(new Emitter<IAutoLua2ConnectProgressEvent>());
	readonly onDidConnectProgress = this._onDidConnectProgress.event;

	private readonly _onDidBuildEvent = this._register(new Emitter<IAutoLua2BuildEvent>());
	readonly onDidBuildEvent = this._onDidBuildEvent.event;

	private settings: IAutoLua2Settings = {
		defaultPort: 8176,
		defaultToken: 'AutoLuaByLiZhi',
		adbPath: '',
		engineRepoPath: '',
		agentApkPath: '',
		fullApkPath: '',
		autoGrantPermissionsOnConnect: false,
		autoUpgradeAgent: true,
		screenshotMethod: 'auto',
		excludePatterns: [...DEFAULT_EXCLUDE_PATTERNS],
	};

	private activeProjectRoot: string | undefined;
	private savedDevices: SavedDeviceConfig[] = [];
	private readonly discoveredDevices = new Map<string, DiscoveredDevice>();
	private adbDevices = new Map<string, AdbDeviceInfo>();
	private readonly sessions = new Map<string, ActiveSession>();
	private readonly uiSessions = new Map<string, AutoLuaUiDebugClient>();
	private readonly interceptEnabled = new Set<string>();
	private readonly pendingIntercepts = new Map<string, (data: Buffer) => void>();
	private readonly connectTokens = new Map<string, { cancelled: boolean }>();
	private readonly gradleRunner = new GradleRunner();
	private templateBuildRunning = false;
	private readonly adb: AdbManager;

	constructor() {
		super();
		this.adb = new AdbManager(() => this.resolveAdbExecutable());
	}

	private log(level: 'info' | 'warn' | 'error', message: string): void {
		this._onDidReceiveServiceLog.fire({ level, message });
	}

	private resolveAdbExecutable(): string {
		const configured = this.settings.adbPath.trim();
		if (configured && fsSync.existsSync(configured)) {
			return configured;
		}
		const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
		const candidates: string[] = [];
		if (process.env['ANDROID_HOME']) {
			candidates.push(path.join(process.env['ANDROID_HOME'], 'platform-tools', exe));
		}
		if (process.env['ANDROID_SDK_ROOT']) {
			candidates.push(path.join(process.env['ANDROID_SDK_ROOT'], 'platform-tools', exe));
		}
		if (process.platform === 'win32') {
			if (process.env['LOCALAPPDATA']) {
				candidates.push(path.join(process.env['LOCALAPPDATA'], 'Android', 'Sdk', 'platform-tools', exe));
			}
			candidates.push(path.join(os.homedir(), 'AppData', 'Local', 'Android', 'Sdk', 'platform-tools', exe));
		} else {
			candidates.push(
				path.join(os.homedir(), 'Library', 'Android', 'sdk', 'platform-tools', exe),
				path.join(os.homedir(), 'Android', 'Sdk', 'platform-tools', exe)
			);
		}
		for (const c of candidates) {
			if (fsSync.existsSync(c)) {
				return c;
			}
		}
		return 'adb';
	}

	private getExcludePatterns(): string[] {
		return this.settings.excludePatterns.length > 0 ? [...this.settings.excludePatterns] : [...DEFAULT_EXCLUDE_PATTERNS];
	}

	private buildDeviceList(): ManagedDevice[] {
		const list: ManagedDevice[] = [];
		const seenHosts = new Set<string>();

		for (const saved of this.savedDevices) {
			const session = this.sessions.get(saved.id);
			const ui = this.uiSessions.get(saved.id);
			seenHosts.add(`${saved.host}:${saved.port}`);
			list.push({
				id: saved.id,
				name: saved.name,
				origin: 'saved',
				host: saved.host,
				port: saved.port,
				token: saved.token,
				adbSerial: saved.adbSerial,
				adbInfo: saved.adbSerial ? this.adbDevices.get(saved.adbSerial) : undefined,
				connected: Boolean(session?.client.isConnected),
				uiDebugConnected: Boolean(ui?.isConnected),
				workerState: session?.client.currentWorkerState ?? AleState.Idle,
				forwardedLocalPort: session?.forwardedLocalPort,
			});
		}

		for (const [serial, adbInfo] of this.adbDevices.entries()) {
			const id = `adb:${serial}`;
			const session = this.sessions.get(id);
			const ui = this.uiSessions.get(id);
			list.push({
				id,
				name: adbInfo.model ? `${adbInfo.model} (${serial})` : serial,
				origin: 'adb',
				host: session?.host ?? (adbInfo.ipAddress || undefined),
				port: this.settings.defaultPort,
				token: this.settings.defaultToken,
				adbSerial: serial,
				adbInfo,
				connected: Boolean(session?.client.isConnected),
				uiDebugConnected: Boolean(ui?.isConnected),
				workerState: session?.client.currentWorkerState ?? AleState.Idle,
				forwardedLocalPort: session?.forwardedLocalPort,
			});
		}

		for (const disc of this.discoveredDevices.values()) {
			if (seenHosts.has(`${disc.host}:${disc.port}`)) {
				continue;
			}
			const id = `lan:${disc.host}:${disc.port}`;
			const session = this.sessions.get(id);
			const ui = this.uiSessions.get(id);
			list.push({
				id,
				name: `LAN ${disc.host}`,
				origin: 'discovered',
				host: disc.host,
				port: disc.port,
				token: this.settings.defaultToken,
				connected: Boolean(session?.client.isConnected),
				uiDebugConnected: Boolean(ui?.isConnected),
				workerState: session?.client.currentWorkerState ?? AleState.Idle,
				discoveredAt: disc.discoveredAt,
			});
		}

		return list;
	}

	private emitDevices(): ManagedDevice[] {
		const list = this.buildDeviceList();
		this._onDidChangeDevices.fire(list);
		return list;
	}

	private findDevice(deviceId: string): ManagedDevice {
		const found = this.buildDeviceList().find(d => d.id === deviceId);
		if (!found) {
			throw new Error(`未找到设备: ${deviceId}`);
		}
		return found;
	}

	async configure(settings: IAutoLua2Settings, activeProjectRoot: string | undefined, savedDevices: SavedDeviceConfig[]): Promise<void> {
		this.settings = { ...settings };
		this.activeProjectRoot = activeProjectRoot;
		this.savedDevices = [...savedDevices];
		this.emitDevices();
	}

	async setActiveProjectRoot(rootPath: string | undefined): Promise<void> {
		this.activeProjectRoot = rootPath;
	}

	async setSavedDevices(savedDevices: SavedDeviceConfig[]): Promise<ManagedDevice[]> {
		this.savedDevices = [...savedDevices];
		return this.emitDevices();
	}

	async getDefaultDocumentsDir(): Promise<string> {
		return path.join(os.homedir(), 'Documents');
	}

	async resolveEngineRepoPath(projectRoot?: string): Promise<string | undefined> {
		const configured = this.settings.engineRepoPath.trim();
		if (configured && (fsSync.existsSync(path.join(configured, 'gradlew.bat')) || fsSync.existsSync(path.join(configured, 'gradlew')))) {
			return configured;
		}
		const candidates: string[] = [];
		if (projectRoot) {
			candidates.push(path.join(path.dirname(projectRoot), 'autolua2'));
		}
		candidates.push(path.join(os.homedir(), 'Documents', 'autolua2'));
		candidates.push(path.resolve(process.cwd(), '..', 'autolua2'));
		for (const c of candidates) {
			if (fsSync.existsSync(path.join(c, 'build_standalone.bat')) || fsSync.existsSync(path.join(c, 'gradlew'))) {
				return c;
			}
		}
		return undefined;
	}

	private findNewestApk(dir: string): string | undefined {
		try {
			if (!fsSync.existsSync(dir)) {
				return undefined;
			}
			const entries = fsSync.readdirSync(dir, { withFileTypes: true })
				.filter(e => e.isFile() && e.name.toLowerCase().endsWith('.apk'))
				.map(e => {
					const full = path.join(dir, e.name);
					return { full, lower: e.name.toLowerCase(), mtimeMs: fsSync.statSync(full).mtimeMs };
				})
				.sort((a, b) => {
					const aUnsigned = a.lower.includes('unsigned') ? 1 : 0;
					const bUnsigned = b.lower.includes('unsigned') ? 1 : 0;
					if (aUnsigned !== bUnsigned) {
						return aUnsigned - bUnsigned;
					}
					return b.mtimeMs - a.mtimeMs;
				});
			return entries[0]?.full;
		} catch {
			return undefined;
		}
	}

	async resolveAgentApkPath(projectRoot?: string): Promise<string | undefined> {
		const configured = (this.settings.agentApkPath || this.settings.fullApkPath || '').trim();
		if (configured && fsSync.existsSync(configured) && fsSync.statSync(configured).isFile()) {
			return configured;
		}
		const repo = await this.resolveEngineRepoPath(projectRoot ?? this.activeProjectRoot);
		const bundled = resolveBundledAgent(repo);
		if (bundled) {
			return bundled.fullPath;
		}
		const dirs: string[] = [];
		if (repo) {
			dirs.push(
				path.join(repo, 'app', 'build', 'outputs', 'apk', 'agent', 'debug'),
				path.join(repo, 'app', 'build', 'outputs', 'apk', 'agent', 'release')
			);
		}
		dirs.push(
			path.join(process.cwd(), 'resources', 'autolua2'),
			path.join(path.dirname(process.execPath), 'resources', 'autolua2')
		);
		for (const dir of dirs) {
			const found = this.findNewestApk(dir);
			if (found) {
				return found;
			}
		}
		return undefined;
	}

	async getStandalonePackageId(projectName: string): Promise<string> {
		return toStandalonePackageId(projectName);
	}

	async scanProjects(workspaceRoots: string[], externalPaths: string[]): Promise<AutoLuaProject[]> {
		const map = new Map<string, AutoLuaProject>();
		for (const root of workspaceRoots) {
			const dirs = await discoverProjectsUnder(root, 2);
			for (const dir of dirs) {
				const proj = await loadProjectFromDir(dir, 'workspace');
				if (proj) {
					map.set(proj.id, proj);
				}
			}
		}
		for (const ext of externalPaths) {
			const proj = await loadProjectFromDir(ext, 'external');
			if (proj && !map.has(proj.id)) {
				map.set(proj.id, proj);
			}
		}
		return Array.from(map.values()).sort((a, b) => {
			if (a.source !== b.source) {
				return a.source === 'workspace' ? -1 : 1;
			}
			return a.name.localeCompare(b.name);
		});
	}

	async loadProject(dirPath: string, source: 'workspace' | 'external'): Promise<AutoLuaProject | undefined> {
		return loadProjectFromDir(dirPath, source);
	}

	async createProject(parentDir: string, kind: ProjectTemplateKind, name: string, version: string, description: string): Promise<string> {
		const targetDir = path.join(parentDir, name);
		const created = await createProjectOnDisk(targetDir, kind, name, version, description, AUTOLUA2_LUA_TYPES_DTS);
		this.log('info', `已创建项目: ${name} (${created})`);
		return created;
	}

	async updatePackageMeta(rootPath: string, patch: Partial<Pick<AutoLuaPackageJson, 'name' | 'version' | 'description'>>): Promise<void> {
		const pkgPath = path.join(rootPath, 'package.json');
		const existing = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as AutoLuaPackageJson;
		const updated: AutoLuaPackageJson = { ...existing, ...patch };
		await fs.writeFile(pkgPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
	}

	async updatePackageJson(rootPath: string, fullPkg: AutoLuaPackageJson): Promise<void> {
		const pkgPath = path.join(rootPath, 'package.json');
		await fs.writeFile(pkgPath, `${JSON.stringify(fullPkg, null, 2)}\n`, 'utf8');
	}

	async bumpVersion(rootPath: string, currentVersion: string): Promise<string> {
		const next = bumpPatchVersion(currentVersion);
		await this.updatePackageMeta(rootPath, { version: next });
		return next;
	}

	async validateProject(rootPath: string) {
		return validateProject(rootPath, this.getExcludePatterns());
	}

	async exportZip(rootPath: string, projectName: string, projectVersion: string, destZipPath: string): Promise<{ fileCount: number; bytes: number; stamp: string }> {
		const packaged = await packageProjectToZip(rootPath, this.getExcludePatterns(), projectName, projectVersion);
		await fs.mkdir(path.dirname(destZipPath), { recursive: true });
		await fs.writeFile(destZipPath, packaged.buffer);
		this.log('info', `已导出 ZIP: ${destZipPath} (${packaged.files.length} 个文件, ${(packaged.buffer.length / 1024).toFixed(1)} KB, stamp=${packaged.stamp.slice(0, 12)})`);
		return { fileCount: packaged.files.length, bytes: packaged.buffer.length, stamp: packaged.stamp };
	}

	async installLuaTypes(rootPath: string): Promise<string> {
		const typesDir = path.join(rootPath, 'types');
		await fs.mkdir(typesDir, { recursive: true });
		const target = path.join(typesDir, 'autolua2.d.lua');
		await fs.writeFile(target, AUTOLUA2_LUA_TYPES_DTS, 'utf8');

		const luarcPath = path.join(rootPath, '.luarc.json');
		try {
			const existing = JSON.parse(await fs.readFile(luarcPath, 'utf8')) as Record<string, unknown>;
			const libs = Array.isArray(existing['workspace.library']) ? [...(existing['workspace.library'] as string[])] : [];
			if (!libs.includes('types')) {
				libs.push('types');
			}
			existing['workspace.library'] = libs;
			existing['runtime.version'] = 'Lua 5.4';
			await fs.writeFile(luarcPath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
		} catch {
			const defaultRc = {
				'$schema': 'https://raw.githubusercontent.com/LuaLS/vscode-lua/master/setting/schema.json',
				'runtime.version': 'Lua 5.4',
				'workspace.library': ['types'],
				'workspace.checkThirdParty': false,
			};
			await fs.writeFile(luarcPath, `${JSON.stringify(defaultRc, null, 2)}\n`, 'utf8');
		}
		this.log('info', `已生成 LuaLS API 类型提示: ${target}`);
		return target;
	}

	async readDirectory(dirPath: string): Promise<IAutoLua2DirEntry[]> {
		try {
			const entries = await fs.readdir(dirPath, { withFileTypes: true });
			const filtered = entries.filter(e => !IGNORED_TREE_NAMES.has(e.name));
			filtered.sort((a, b) => {
				if (a.isDirectory() !== b.isDirectory()) {
					return a.isDirectory() ? -1 : 1;
				}
				return a.name.localeCompare(b.name);
			});
			return filtered.map(e => ({
				name: e.name,
				fullPath: path.join(dirPath, e.name),
				isDir: e.isDirectory(),
			}));
		} catch {
			return [];
		}
	}

	async createLuaFile(rootPath: string, relativePath: string): Promise<string> {
		const norm = relativePath.trim().replace(/\\/g, '/');
		const withExt = norm.endsWith('.lua') ? norm : `${norm}.lua`;
		const full = path.join(rootPath, ...withExt.split('/'));
		await fs.mkdir(path.dirname(full), { recursive: true });
		if (!fsSync.existsSync(full)) {
			const isModule = withExt.startsWith('src/libs/');
			const content = isModule
				? `local M = {}\n\nfunction M.hello()\n    print("hello from ${path.basename(withExt)}")\nend\n\nreturn M\n`
				: `-- ${withExt}\nprint("running ${path.basename(withExt)}")\n`;
			await fs.writeFile(full, content, 'utf8');
		}
		return full;
	}

	async readTextFile(filePath: string): Promise<string> {
		return fs.readFile(filePath, 'utf8');
	}

	async writeTextFile(filePath: string, content: string): Promise<void> {
		await fs.mkdir(path.dirname(filePath), { recursive: true });
		await fs.writeFile(filePath, content, 'utf8');
	}

	async fileExists(filePath: string): Promise<boolean> {
		return fsSync.existsSync(filePath);
	}

	async readFeatureLibrary(filePath: string): Promise<string> {
		try {
			return await fs.readFile(filePath, 'utf8');
		} catch {
			return '[]';
		}
	}

	async writeFeatureLibrary(filePath: string, jsonText: string): Promise<void> {
		await fs.mkdir(path.dirname(filePath), { recursive: true });
		await fs.writeFile(filePath, jsonText, 'utf8');
	}

	async savePngBase64(destPath: string, base64Data: string): Promise<void> {
		const cleaned = base64Data.replace(/^data:image\/\w+;base64,/, '');
		await fs.mkdir(path.dirname(destPath), { recursive: true });
		await fs.writeFile(destPath, Buffer.from(cleaned, 'base64'));
	}

	async readFileBase64(filePath: string): Promise<string> {
		return (await fs.readFile(filePath)).toString('base64');
	}

	async getDevices(): Promise<ManagedDevice[]> {
		return this.buildDeviceList();
	}

	async refreshAdb(): Promise<AdbDeviceInfo[]> {
		const list = await this.adb.listDevices();
		const next = new Map<string, AdbDeviceInfo>();
		for (const item of list) {
			const prev = this.adbDevices.get(item.serial);
			next.set(item.serial, prev ? { ...prev, ...item } : item);
		}
		this.adbDevices = next;
		this.emitDevices();
		for (const item of list) {
			if (item.state === 'device') {
				void this.adb.inspectDevice(item.serial).then(detail => {
					const cur = this.adbDevices.get(item.serial);
					if (cur) {
						this.adbDevices.set(item.serial, { ...cur, ...detail });
						this.emitDevices();
					}
				}).catch(() => undefined);
			}
		}
		return list;
	}

	async discoverLan(port = this.settings.defaultPort, timeoutMs = 2500): Promise<ManagedDevice[]> {
		this.log('info', `正在扫描局域网 AutoLua2 设备 (UDP ${port})...`);
		const found = await discoverLanDevices(port, timeoutMs);
		for (const dev of found) {
			this.discoveredDevices.set(`${dev.host}:${dev.port}`, dev);
		}
		this.log('info', `局域网扫描完成，发现 ${found.length} 台设备。`);
		return this.emitDevices();
	}

	async connectWirelessAdb(address: string): Promise<string> {
		const out = await this.adb.connectWireless(address);
		await this.refreshAdb();
		return out;
	}

	async inspectAdbDevice(serial: string): Promise<AdbDeviceInfo> {
		const info = await this.adb.inspectDevice(serial);
		const cur = this.adbDevices.get(serial);
		if (cur) {
			this.adbDevices.set(serial, { ...cur, ...info });
			this.emitDevices();
		}
		return info;
	}

	async getAdbDeviceState(serial: string): Promise<string> {
		return this.adb.getDeviceState(serial);
	}

	async isPackageInstalled(serial: string, packageName: string): Promise<boolean> {
		return this.adb.isPackageInstalled(serial, packageName);
	}

	async hasOverlayPermission(serial: string, packageName: string): Promise<boolean> {
		return this.adb.hasOverlayPermission(serial, packageName);
	}

	async connectDevice(deviceId: string, options?: { useAdbForward?: boolean; host?: string; port?: number; token?: string; timeoutMs?: number; quiet?: boolean }): Promise<ManagedDevice> {
		const device = this.findDevice(deviceId);
		if (this.sessions.has(deviceId) || this.uiSessions.has(deviceId)) {
			await this.disconnectDevice(deviceId);
		}

		const remotePort = options?.port ?? device.port ?? this.settings.defaultPort;
		const token = options?.token ?? device.token ?? this.settings.defaultToken;
		const timeoutMs = options?.timeoutMs ?? 8000;
		const quiet = Boolean(options?.quiet);
		let targetHost = options?.host ?? device.host;
		let targetPort = remotePort;
		let forwardedLocalPort: number | undefined;

		if (options?.useAdbForward || (!targetHost && device.adbSerial)) {
			if (!device.adbSerial) {
				throw new Error('该设备没有关联 ADB 序列号，请先填写 IP 地址。');
			}
			forwardedLocalPort = await this.adb.forwardPort(device.adbSerial, remotePort);
			targetHost = '127.0.0.1';
			targetPort = forwardedLocalPort;
			if (!quiet) {
				this.log('info', `已建立 ADB 端口转发: ${device.adbSerial} tcp:${forwardedLocalPort} -> tcp:${remotePort}`);
			}
		}
		if (!targetHost) {
			throw new Error('缺少设备 IP 地址，请先编辑设备或通过 ADB 端口转发连接。');
		}

		const client = new AutoLuaDebugClient({ getProjectRoot: () => this.activeProjectRoot });
		client.setResourceInterceptor((req, reply) => {
			if (!req.path.startsWith(DBG_RESOURCE_PREFIX) || !this.interceptEnabled.has(deviceId)) {
				return false;
			}
			this.pendingIntercepts.set(`${deviceId}:${req.id}`, reply);
			this._onDidReceiveDebugIntercept.fire({ deviceId, requestId: req.id, path: req.path });
			return true;
		});

		const session: ActiveSession = {
			deviceId,
			client,
			host: targetHost,
			port: targetPort,
			forwardedLocalPort,
			adbSerial: device.adbSerial,
		};

		let connectedOnce = false;
		client.on('workerState', (state: AleState) => {
			this.log('info', `[${device.name}] 脚本状态变更: ${formatAleState(state)}`);
			this._onDidWorkerStateChange.fire({ deviceId, state });
			this.emitDevices();
		});
		client.on('log', (entry: LogEntry) => {
			this._onDidReceiveScriptLog.fire({ deviceId, deviceName: device.name, entry });
		});
		client.on('warning', (msg: string) => this.log('warn', `[${device.name}] ${msg}`));
		client.on('error', (err: Error) => {
			if (!quiet || connectedOnce) {
				this.log('error', `[${device.name}] 调试连接异常: ${err.message}`);
			}
		});
		client.on('disconnected', (reason?: string) => {
			if (this.sessions.get(deviceId)?.client === client) {
				this.sessions.delete(deviceId);
				if (forwardedLocalPort && device.adbSerial) {
					void this.adb.removeForward(device.adbSerial, forwardedLocalPort);
				}
				this.log('info', `[${device.name}] 调试连接已断开 (${reason ?? 'unknown'})`);
				this._onDidWorkerStateChange.fire({ deviceId, state: AleState.Idle });
				this.emitDevices();
			}
		});

		try {
			await client.connect(targetHost, targetPort, token, timeoutMs);
		} catch (err) {
			if (forwardedLocalPort && device.adbSerial) {
				await this.adb.removeForward(device.adbSerial, forwardedLocalPort);
			}
			throw err;
		}

		connectedOnce = true;
		this.sessions.set(deviceId, session);
		if (quiet && forwardedLocalPort && device.adbSerial) {
			this.log('info', `已建立 ADB 端口转发: ${device.adbSerial} tcp:${forwardedLocalPort} -> tcp:${remotePort}`);
		}
		this.log('info', `已连接到 [${device.name}] (${targetHost}:${targetPort})`);
		this.emitDevices();
		return this.findDevice(deviceId);
	}

	async cancelAutoConnect(deviceId: string): Promise<void> {
		const token = this.connectTokens.get(deviceId);
		if (token) {
			token.cancelled = true;
		}
	}

	private async checkAndMaybeGrantOverlay(serial: string, devName: string): Promise<boolean> {
		let hasOverlay = await this.adb.hasOverlayPermission(serial, AGENT_APP_PACKAGE).catch(() => true);
		if (!hasOverlay && this.settings.autoGrantPermissionsOnConnect) {
			const notes = await this.adb.grantCommonPermissions(serial, AGENT_APP_PACKAGE).catch(() => []);
			this.log('info', `[${devName}] 已按设置自动授予权限: ${notes.join('; ')}`);
			hasOverlay = await this.adb.hasOverlayPermission(serial, AGENT_APP_PACKAGE).catch(() => true);
		}
		return !hasOverlay;
	}

	private async sleepCancel(ms: number, token: { cancelled: boolean }): Promise<boolean> {
		const step = 150;
		let elapsed = 0;
		while (elapsed < ms) {
			if (token.cancelled) {
				return false;
			}
			await new Promise(r => setTimeout(r, Math.min(step, ms - elapsed)));
			elapsed += step;
		}
		return !token.cancelled;
	}

	async ensureConnected(deviceId: string, options?: IAutoLua2EnsureConnectedOptions): Promise<IAutoLua2ConnectResult> {
		const existing = this.sessions.get(deviceId);
		if (existing?.client.isConnected) {
			const curDev = this.findDevice(deviceId);
			const missingOverlay = curDev.adbSerial
				? await this.checkAndMaybeGrantOverlay(curDev.adbSerial, curDev.name)
				: false;
			return { device: curDev, installedNow: false, missingOverlay };
		}

		const prev = this.connectTokens.get(deviceId);
		if (prev) {
			prev.cancelled = true;
		}
		const token = { cancelled: false };
		this.connectTokens.set(deviceId, token);

		const report = (message: string) => {
			if (!token.cancelled) {
				this._onDidConnectProgress.fire({ deviceId, message });
			}
		};

		try {
			const dev = this.findDevice(deviceId);
			const useAdbForward = options?.useAdbForward ?? (dev.origin === 'adb' && Boolean(dev.adbSerial));
			if (!dev.adbSerial) {
				report('正在连接 TCP 调试服务...');
				const connected = await this.connectDevice(deviceId, { useAdbForward: false });
				return { device: connected, installedNow: false, missingOverlay: false };
			}

			const serial = dev.adbSerial;
			report('检查 ADB 设备状态...');
			const adbState = await this.adb.getDeviceState(serial);
			if (token.cancelled) { return { device: dev, installedNow: false, missingOverlay: false, cancelled: true }; }
			if (adbState === 'unauthorized') {
				throw new Error('ADB 设备未授权，请在模拟器/手机上允许 USB 调试后重试。');
			}
			if (adbState !== 'device') {
				throw new Error(`ADB 设备当前不可用 (${adbState})，请确认模拟器已就绪并刷新设备列表。`);
			}

			report('检查 AutoLua2 Agent 安装状态...');
			const installed = await this.adb.isPackageInstalled(serial, AGENT_APP_PACKAGE);
			if (token.cancelled) { return { device: dev, installedNow: false, missingOverlay: false, cancelled: true }; }

			let installedNow = false;
			let upgradedNow = false;
			if (!installed) {
				const apkPath = options?.apkPath || await this.resolveAgentApkPath(options?.projectRoot);
				if (!apkPath) {
					throw new Error(`${ERR_AGENT_APK_NOT_FOUND}: 设备上未安装 AutoLua2 Agent，且未找到本地 APK。请在设置 autolua2.agentApkPath 中指定，或手动选择 APK 安装。`);
				}
				report(`未检测到 AutoLua2 Agent，正在自动安装 ${path.basename(apkPath)}...`);
				this.log('info', `[${dev.name}] 未检测到 ${AGENT_APP_PACKAGE}，正在自动安装: ${apkPath}`);
				const out = await this.adb.installApk(serial, apkPath);
				this.log('info', `[${dev.name}] 自动安装完成: ${out}`);
				installedNow = true;
				await this.inspectAdbDevice(serial).catch(() => undefined);
				if (token.cancelled) { return { device: dev, installedNow, missingOverlay: false, cancelled: true }; }
			} else {
				if (this.settings.autoUpgradeAgent !== false) {
					const repo = await this.resolveEngineRepoPath(options?.projectRoot ?? this.activeProjectRoot);
					const bundled = resolveBundledAgent(repo);
					if (bundled && bundled.versionCode > 0) {
						const curVer = await this.adb.getPackageVersionInfo(serial, AGENT_APP_PACKAGE);
						if (curVer && curVer.versionCode > 0 && curVer.versionCode < bundled.versionCode) {
							report(`检测到新版本 AutoLua2 Agent (${curVer.versionName || curVer.versionCode} -> ${bundled.versionName})，正在自动升级...`);
							this.log('info', `[${dev.name}] 自动升级 Agent: v${curVer.versionName}(${curVer.versionCode}) -> v${bundled.versionName}(${bundled.versionCode})`);
							try {
								await this.adb.installApk(serial, bundled.fullPath);
								upgradedNow = true;
								installedNow = true;
								await this.inspectAdbDevice(serial).catch(() => undefined);
							} catch (upgradeErr) {
								this.log('warn', `[${dev.name}] 自动升级 Agent 失败，将继续使用当前已安装版本: ${upgradeErr instanceof Error ? upgradeErr.message : String(upgradeErr)}`);
							}
							if (token.cancelled) { return { device: dev, installedNow, upgradedNow, missingOverlay: false, cancelled: true }; }
						}
					}
				}
				if (!upgradedNow) {
					report('正在尝试连接调试服务...');
					try {
						const connected = await this.connectDevice(deviceId, { useAdbForward, timeoutMs: 2500, quiet: true });
						if (token.cancelled) {
							await this.disconnectDevice(deviceId).catch(() => undefined);
							return { device: dev, installedNow: false, missingOverlay: false, cancelled: true };
						}
						const missingOverlay = await this.checkAndMaybeGrantOverlay(serial, dev.name);
						return { device: connected, installedNow: false, missingOverlay };
					} catch (err) {
						if (isAuthFailureError(err)) {
							throw err;
						}
					}
				}
			}

			if (token.cancelled) { return { device: dev, installedNow, missingOverlay: false, cancelled: true }; }
			report('正在启动 AutoLua2 Agent 并拉起调试服务...');
			this.log('info', `[${dev.name}] 正在启动 ${AGENT_APP_PACKAGE} (AUTO_START_DEBUG)...`);
			await this.adb.launchApp(serial, AGENT_APP_PACKAGE, { autoStartDebug: true });

			const deadline = Date.now() + 45000;
			if (!(await this.sleepCancel(1500, token))) {
				return { device: dev, installedNow, missingOverlay: false, cancelled: true };
			}
			while (Date.now() < deadline) {
				if (token.cancelled) {
					return { device: dev, installedNow, missingOverlay: false, cancelled: true };
				}
				const remainSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
				report(`等待调试服务就绪 (${remainSec}s)，如模拟器弹出 Root 授权请点击「允许」...`);
				try {
					const connected = await this.connectDevice(deviceId, { useAdbForward, timeoutMs: 2500, quiet: true });
					if (token.cancelled) {
						await this.disconnectDevice(deviceId).catch(() => undefined);
						return { device: dev, installedNow, missingOverlay: false, cancelled: true };
					}
					const missingOverlay = await this.checkAndMaybeGrantOverlay(serial, dev.name);
					return { device: connected, installedNow, upgradedNow, missingOverlay };
				} catch (err) {
					if (isAuthFailureError(err)) {
						throw err;
					}
				}
				if (!(await this.sleepCancel(1200, token))) {
					return { device: dev, installedNow, missingOverlay: false, cancelled: true };
				}
			}
			const action = installedNow ? '已自动安装并启动' : '已启动';
			throw new Error(`${action} AutoLua2 Agent，但等待调试服务超时 (45s)。请在模拟器上点击「允许」Root 授权，并确认 AutoLua2 Agent 的「调试开发服务」(端口 ${dev.port}) 已开启后重试。`);
		} finally {
			if (this.connectTokens.get(deviceId) === token) {
				this.connectTokens.delete(deviceId);
			}
		}
	}

	async disconnectDevice(deviceId: string): Promise<void> {
		const ui = this.uiSessions.get(deviceId);
		if (ui) {
			this.uiSessions.delete(deviceId);
			ui.disconnect();
		}
		const session = this.sessions.get(deviceId);
		if (session) {
			this.sessions.delete(deviceId);
			session.client.disconnect();
			if (session.forwardedLocalPort && session.adbSerial) {
				await this.adb.removeForward(session.adbSerial, session.forwardedLocalPort);
			}
		}
		this.emitDevices();
	}

	async connectUiDebug(deviceId: string): Promise<void> {
		const existing = this.uiSessions.get(deviceId);
		if (existing?.isConnected) {
			return;
		}
		const device = this.findDevice(deviceId);
		const session = this.sessions.get(deviceId);
		const host = session?.host ?? device.host;
		const port = session?.port ?? device.port ?? this.settings.defaultPort;
		if (!host) {
			throw new Error('请先连接设备（或通过 ADB 端口转发连接），再开启 UI 热重载调试。');
		}
		const uiClient = new AutoLuaUiDebugClient({ getProjectRoot: () => this.activeProjectRoot });
		uiClient.on('log', (msg: { text: string; isError: boolean }) => {
			this.log(msg.isError ? 'error' : 'info', `[UI:${device.name}] ${msg.text}`);
		});
		uiClient.on('error', (err: Error) => this.log('error', `[UI:${device.name}] 异常: ${err.message}`));
		uiClient.on('disconnected', () => {
			if (this.uiSessions.get(deviceId) === uiClient) {
				this.uiSessions.delete(deviceId);
				this.log('info', `[UI:${device.name}] UI 热重载会话已断开`);
				this.emitDevices();
			}
		});
		await uiClient.connect(host, port, device.token ?? this.settings.defaultToken);
		this.uiSessions.set(deviceId, uiClient);
		this.log('info', `[UI:${device.name}] UI 热重载会话已建立`);
		this.emitDevices();
	}

	async disconnectUiDebug(deviceId: string): Promise<void> {
		const ui = this.uiSessions.get(deviceId);
		if (ui) {
			this.uiSessions.delete(deviceId);
			ui.disconnect();
			this.emitDevices();
		}
	}

	async reloadUi(deviceId: string, projectRoot: string, changedFile?: string): Promise<void> {
		const device = this.findDevice(deviceId);
		const uiClient = this.uiSessions.get(deviceId);
		if (!uiClient?.isConnected) {
			throw new Error('UI 热重载会话未连接');
		}
		await uiClient.pushAndReloadUi(projectRoot, device.port ?? this.settings.defaultPort, changedFile);
		this.log('info', `[UI:${device.name}] 已推送并触发热重载`);
	}

	async runCode(deviceId: string, code: string, options?: IAutoLua2RunCodeOptions): Promise<void> {
		const session = this.sessions.get(deviceId);
		if (!session?.client.isConnected) {
			throw new Error('目标设备未连接调试服务，请先连接设备。');
		}
		session.client.executeCode(code, CodeType.kText, options);
	}

	async stopScript(deviceId: string): Promise<void> {
		const session = this.sessions.get(deviceId);
		if (!session?.client.isConnected) {
			throw new Error('目标设备未连接调试服务。');
		}
		session.client.interrupt();
	}

	async pauseScript(deviceId: string): Promise<void> {
		const session = this.sessions.get(deviceId);
		if (!session?.client.isConnected) {
			throw new Error('目标设备未连接调试服务。');
		}
		session.client.pause();
	}

	async resumeScript(deviceId: string): Promise<void> {
		const session = this.sessions.get(deviceId);
		if (!session?.client.isConnected) {
			throw new Error('目标设备未连接调试服务。');
		}
		session.client.resume();
	}

	async getWorkerState(deviceId: string): Promise<AleState> {
		return this.sessions.get(deviceId)?.client.currentWorkerState ?? AleState.Idle;
	}

	async setDebugInterceptEnabled(deviceId: string, enabled: boolean): Promise<void> {
		if (enabled) {
			this.interceptEnabled.add(deviceId);
		} else {
			this.interceptEnabled.delete(deviceId);
			for (const [key, reply] of Array.from(this.pendingIntercepts.entries())) {
				if (key.startsWith(`${deviceId}:`)) {
					this.pendingIntercepts.delete(key);
					reply(Buffer.from('q', 'utf8'));
				}
			}
		}
	}

	async replyDebugIntercept(deviceId: string, requestId: number, replyText: string): Promise<void> {
		const key = `${deviceId}:${requestId}`;
		const reply = this.pendingIntercepts.get(key);
		if (reply) {
			this.pendingIntercepts.delete(key);
			reply(Buffer.from(replyText, 'utf8'));
		}
	}

	async deployViaAdb(
		deviceId: string,
		rootPath: string,
		projectName: string,
		projectVersion: string,
		packageName: string,
		preservePaths?: readonly string[]
	): Promise<{ remotePath: string; fileCount: number; packageName: string }> {
		const device = this.findDevice(deviceId);
		if (!device.adbSerial) {
			throw new Error('该设备未关联 ADB 序列号，无法使用 ADB 推送。');
		}
		const targetPkg = packageName.trim() || toStandalonePackageId(projectName);
		const res = await this.adb.deployProjectDirect({
			serial: device.adbSerial,
			packageName: targetPkg,
			localRoot: rootPath,
			projectName,
			projectVersion,
			excludePatterns: this.getExcludePatterns(),
			preservePaths,
		});
		this.log('info', `ADB 热推成功: ${projectName} -> ${device.name}:${res.remotePath} (${res.fileCount} 个文件)`);
		return { ...res, packageName: targetPkg };
	}

	async syncIncrementalRes(
		deviceId: string,
		rootPath: string,
		projectName: string,
		packageName: string
	): Promise<{ uploaded: number; skipped: number; deleted: number }> {
		const device = this.findDevice(deviceId);
		if (!device.adbSerial) {
			throw new Error('增量同步 res/ 需要设备关联 ADB 序列号。');
		}
		const serial = device.adbSerial;
		const targetPkg = packageName.trim() || toStandalonePackageId(projectName);
		const safeName = projectName.replace(/[/\\:*?"<>|]+/g, '_').trim() || 'standalone';
		const remoteRes = `/storage/emulated/0/Android/data/${targetPkg}/files/standalone/${safeName}/res`;
		const localRes = path.join(rootPath, 'res');
		if (!fsSync.existsSync(localRes)) {
			return { uploaded: 0, skipped: 0, deleted: 0 };
		}

		const localHashes = new Map<string, string>();
		const walkRes = async (dir: string): Promise<void> => {
			const entries = await fs.readdir(dir, { withFileTypes: true });
			for (const e of entries) {
				const full = path.join(dir, e.name);
				const rel = path.relative(localRes, full).replace(/\\/g, '/');
				if (rel === 'config.json' || rel.startsWith('presets/')) { continue; }
				if (e.isDirectory()) { await walkRes(full); }
				else if (e.isFile()) {
					const hash = crypto.createHash('sha256').update(await fs.readFile(full)).digest('hex');
					localHashes.set(rel, hash);
				}
			}
		};
		await walkRes(localRes);

		const sq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
		const remoteIndexRaw = await this.adb.shell(serial, `cat ${sq(`${remoteRes}/.res_hashes.json`)} 2>/dev/null || true`, 8000).catch(() => '');
		let remoteHashes: Record<string, string> = {};
		try {
			if (remoteIndexRaw.trim()) { remoteHashes = JSON.parse(remoteIndexRaw) as Record<string, string>; }
		} catch {
			remoteHashes = {};
		}

		let uploaded = 0;
		let skipped = 0;
		let deleted = 0;
		for (const [rel, hash] of localHashes.entries()) {
			if (remoteHashes[rel] === hash) {
				skipped++;
				continue;
			}
			const remoteFile = `${remoteRes}/${rel}`;
			const remoteDir = path.posix.dirname(remoteFile);
			await this.adb.shell(serial, `mkdir -p ${sq(remoteDir)}`, 8000);
			await this.adb.pushFile(serial, path.join(localRes, ...rel.split('/')), remoteFile);
			uploaded++;
		}
		for (const rel of Object.keys(remoteHashes)) {
			if (!localHashes.has(rel) && !rel.includes('..') && rel !== 'config.json' && !rel.startsWith('presets/')) {
				await this.adb.shell(serial, `rm -f ${sq(`${remoteRes}/${rel}`)}`, 8000).catch(() => undefined);
				deleted++;
			}
		}
		const tmpIdx = path.join(os.tmpdir(), `al2_res_hashes_${Date.now()}.json`);
		try {
			await fs.writeFile(tmpIdx, JSON.stringify(Object.fromEntries(localHashes), null, 2), 'utf8');
			await this.adb.shell(serial, `mkdir -p ${sq(remoteRes)}`, 8000);
			await this.adb.pushFile(serial, tmpIdx, `${remoteRes}/.res_hashes.json`);
		} finally {
			await fs.rm(tmpIdx, { force: true }).catch(() => undefined);
		}
		this.log('info', `[${device.name}] 增量 res/ 同步完成: 上传 ${uploaded}, 跳过 ${skipped}, 删除 ${deleted}`);
		return { uploaded, skipped, deleted };
	}

	async listStandaloneTemplates(engineRepoPath?: string): Promise<IAutoLua2TemplateInfo[]> {
		const repo = engineRepoPath?.trim() || await this.resolveEngineRepoPath(this.activeProjectRoot);
		return listAvailableTemplates(repo).map(t => ({
			id: t.id,
			abi: t.abi,
			abis: t.abis,
			includeOcr: Boolean(t.includeOcr),
			variant: t.variant,
			bytes: t.bytes,
			file: t.file,
			fullPath: t.fullPath,
		}));
	}

	async hasLuacBinary(): Promise<boolean> {
		const repo = await this.resolveEngineRepoPath(this.activeProjectRoot);
		const extra = repo ? [path.join(repo, 'tools')] : [];
		return Boolean(findLuacBinary(extra));
	}

	async startGradleBuild(req: IAutoLua2BuildRequest): Promise<void> {
		if (this.gradleRunner.isRunning || this.templateBuildRunning) {
			throw new Error('当前已有正在进行的 APK 构建任务，请等待完成或先取消。');
		}
		const repo = req.engineRepoPath?.trim() || await this.resolveEngineRepoPath(req.projectRoot);
		const mode = req.mode ?? 'auto';
		const matchedTemplate = mode !== 'gradle'
			? findMatchingTemplate({ release: req.release, abis: req.abis, includeOcr: req.includeOcr }, repo)
			: undefined;

		if (mode === 'template' || (mode === 'auto' && matchedTemplate)) {
			this.templateBuildRunning = true;
			const cmdLabel = `template-repackage --template=${matchedTemplate?.id ?? 'auto'} --project="${req.projectRoot}"`;
			this.log('info', `开始模板极速重打包 (${req.release ? 'Release' : 'Debug'}): ${req.projectRoot}`);
			this._onDidBuildEvent.fire({ type: 'start', command: cmdLabel });
			void repackageStandaloneApk(
				{ ...req, engineRepoPath: repo },
				this.getExcludePatterns(),
				line => this._onDidBuildEvent.fire({ type: 'stdout', line }),
				req.signing
			).then(res => {
				this.templateBuildRunning = false;
				const msg = `模板打包成功 (${(res.elapsedMs / 1000).toFixed(2)}s, ${(res.bytes / 1024 / 1024).toFixed(2)} MB): ${res.apkPath}`;
				this.log('info', `[Build] ${msg}`);
				this._onDidBuildEvent.fire({ type: 'done', exitCode: 0, apkPath: res.apkPath, message: msg });
			}, err => {
				this.templateBuildRunning = false;
				const msg = err instanceof Error ? err.message : String(err);
				this.log('error', `[Build] ${msg}`);
				this._onDidBuildEvent.fire({ type: 'done', exitCode: 1, message: `模板打包失败: ${msg}` });
			});
			return;
		}

		if (!repo) {
			throw new Error('未找到匹配的预置模板 APK，且未配置 autolua2 安卓源码仓库（含 gradlew）。请在设置 autolua2.engineRepoPath 中指定仓库路径，或放置模板到 resources/autolua2/templates/。');
		}
		this.log('info', `开始 Gradle 构建独立 APK (${req.release ? 'Release' : 'Debug'}): ${req.projectRoot}`);
		this.gradleRunner.start(repo, req, ev => {
			if (ev.type === 'start' && ev.command) {
				this.log('info', `[Build] $ ${ev.command}`);
			} else if (ev.type === 'done' && ev.message) {
				this.log(ev.exitCode === 0 ? 'info' : 'error', `[Build] ${ev.message}`);
			} else if (ev.type === 'error' && ev.message) {
				this.log('error', `[Build] ${ev.message}`);
			}
			this._onDidBuildEvent.fire(ev);
		});
	}

	async cancelGradleBuild(): Promise<void> {
		this.gradleRunner.cancel();
	}

	async isBuildRunning(): Promise<boolean> {
		return this.gradleRunner.isRunning || this.templateBuildRunning;
	}

	async dumpUiHierarchy(deviceId: string): Promise<IAutoLua2UiDumpResult> {
		const device = this.findDevice(deviceId);
		const session = this.sessions.get(deviceId);

		if (session?.client.isConnected) {
			try {
				const [shot, rawJson] = await Promise.all([
					this.captureScreenshot(deviceId, { format: 'jpeg', quality: 88, preferDebug: !device.adbSerial }),
					session.client.dumpNodes(8000, false),
				]);
				const root = rawJson ? (JSON.parse(rawJson) as UiNodeInfo) : null;
				if (root) {
					return {
						root,
						xml: rawJson,
						pngBase64: shot.pngBase64,
						mimeType: shot.mimeType ?? 'image/png',
						method: 'debug',
					};
				}
			} catch (err) {
				if (!device.adbSerial) {
					throw new Error(`协议 v2 抓取控件树失败: ${err instanceof Error ? err.message : String(err)}`);
				}
				this.log('warn', `协议 v2 DumpNode 失败，自动回退 ADB uiautomator: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		if (!device.adbSerial) {
			throw new Error('抓取控件树需要连接调试服务（协议 v2）或关联 ADB 序列号。');
		}
		const [shot, dump] = await Promise.all([
			this.captureScreenshot(deviceId),
			this.adb.dumpUiHierarchy(device.adbSerial),
		]);
		return {
			root: dump.root,
			xml: dump.xml,
			pngBase64: shot.pngBase64,
			mimeType: shot.mimeType ?? 'image/png',
			method: 'adb',
		};
	}

	async captureScreenshot(deviceId: string, options?: IAutoLua2ScreenshotOptions): Promise<IAutoLua2ScreenshotResult> {
		const device = this.findDevice(deviceId);
		const mode = this.settings.screenshotMethod;
		const session = this.sessions.get(deviceId);
		const wantJpeg = options?.format === 'jpeg';
		const debugOpts = {
			format: options?.format ?? (wantJpeg ? 'jpeg' : 'png'),
			quality: options?.quality ?? (wantJpeg ? 75 : undefined),
			maxWidth: options?.maxWidth,
		} as const;

		if (session?.client.isConnected && (mode === 'debug' || options?.preferDebug || wantJpeg || Boolean(options?.maxWidth))) {
			try {
				const resp = await session.client.captureScreenshotEx(wantJpeg ? 6000 : 10000, debugOpts);
				const isJpeg = resp.format === 1 || (resp.data.length >= 2 && resp.data[0] === 0xff && resp.data[1] === 0xd8);
				return {
					pngBase64: resp.data.toString('base64'),
					mimeType: isJpeg ? 'image/jpeg' : 'image/png',
					method: 'debug',
					bytes: resp.data.length,
					width: resp.width,
					height: resp.height,
				};
			} catch (err) {
				if (mode === 'debug' || !device.adbSerial) {
					throw err;
				}
				this.log('warn', `调试协议截图失败，自动回退到 ADB 截图: ${(err as Error).message}`);
			}
		}
		if (mode === 'debug') {
			throw new Error('当前设置为仅调试协议截图，但设备未连接调试服务。');
		}
		if (mode === 'adb') {
			if (!device.adbSerial) {
				throw new Error('当前设置为仅 ADB 截图，但设备未关联 ADB 序列号。');
			}
			const png = await this.adb.screencap(device.adbSerial);
			return { pngBase64: png.toString('base64'), mimeType: 'image/png', method: 'adb', bytes: png.length };
		}

		// In auto mode, prefer ADB screencap for lossless PNG over ADB forward, or off-loop debug JPEG/PNG over Wi-Fi.
		const preferAdb = Boolean(device.adbSerial) && (!session?.client.isConnected || Boolean(session.forwardedLocalPort));
		if (preferAdb && device.adbSerial) {
			try {
				const png = await this.adb.screencap(device.adbSerial);
				return { pngBase64: png.toString('base64'), mimeType: 'image/png', method: 'adb', bytes: png.length };
			} catch (err) {
				if (!session?.client.isConnected) {
					throw err;
				}
				this.log('warn', `ADB 截图失败，自动回退到调试协议截图: ${(err as Error).message}`);
			}
		}
		if (session?.client.isConnected) {
			try {
				const resp = await session.client.captureScreenshotEx(10000, debugOpts);
				const isJpeg = resp.format === 1 || (resp.data.length >= 2 && resp.data[0] === 0xff && resp.data[1] === 0xd8);
				return {
					pngBase64: resp.data.toString('base64'),
					mimeType: isJpeg ? 'image/jpeg' : 'image/png',
					method: 'debug',
					bytes: resp.data.length,
					width: resp.width,
					height: resp.height,
				};
			} catch (err) {
				if (!device.adbSerial || preferAdb) {
					throw err;
				}
				this.log('warn', `调试协议截图失败，自动回退到 ADB 截图: ${(err as Error).message}`);
			}
		}
		if (device.adbSerial) {
			const png = await this.adb.screencap(device.adbSerial);
			return { pngBase64: png.toString('base64'), mimeType: 'image/png', method: 'adb', bytes: png.length };
		}
		throw new Error('无法截图：设备既未连接调试服务，也没有关联 ADB。');
	}

	async remoteTap(deviceId: string, x: number, y: number): Promise<string> {
		const device = this.findDevice(deviceId);
		const rx = Math.round(x);
		const ry = Math.round(y);
		if (device.adbSerial) {
			await this.adb.tap(device.adbSerial, rx, ry);
			return `已通过 ADB 点击 (${rx}, ${ry})`;
		}
		const session = this.sessions.get(deviceId);
		if (session?.client.isConnected) {
			session.client.executeCode(`tap(${rx}, ${ry})`, CodeType.kText, { transient: true });
			return `已发送 tap(${rx}, ${ry})`;
		}
		throw new Error('设备未连接且无 ADB。');
	}

	async remoteSwipe(deviceId: string, x1: number, y1: number, x2: number, y2: number, durationMs = 220): Promise<string> {
		const device = this.findDevice(deviceId);
		const rx1 = Math.round(x1), ry1 = Math.round(y1), rx2 = Math.round(x2), ry2 = Math.round(y2);
		const dur = Math.max(30, Math.min(5000, Math.round(durationMs)));
		if (device.adbSerial) {
			await this.adb.swipe(device.adbSerial, rx1, ry1, rx2, ry2, dur);
			return `已通过 ADB 滑动 (${rx1},${ry1}) -> (${rx2},${ry2})`;
		}
		const session = this.sessions.get(deviceId);
		if (session?.client.isConnected) {
			session.client.executeCode(`swipe(${rx1}, ${ry1}, ${rx2}, ${ry2}, ${dur})`, CodeType.kText, { transient: true });
			return `已发送 swipe(${rx1},${ry1}) -> (${rx2},${ry2})`;
		}
		throw new Error('设备未连接且无 ADB。');
	}

	async remoteKey(deviceId: string, keyCode: number): Promise<string> {
		const device = this.findDevice(deviceId);
		const kc = Math.trunc(keyCode);
		if (device.adbSerial) {
			await this.adb.keyEvent(device.adbSerial, kc);
			return `已通过 ADB 发送按键 ${kc}`;
		}
		const session = this.sessions.get(deviceId);
		if (session?.client.isConnected) {
			session.client.executeCode(`keyDown(${kc}); sleep(40); keyUp(${kc})`, CodeType.kText, { transient: true });
			return `已发送按键 ${kc}`;
		}
		throw new Error('设备未连接且无 ADB。');
	}

	async activateAdbShellEngine(serial: string, packageName = AGENT_APP_PACKAGE): Promise<string> {
		const msg = await this.adb.activateShellServer(serial, packageName);
		this.log('info', msg);
		return msg;
	}

	async launchApp(serial: string, packageName: string, uiOnly: boolean, autoStartDebug = false): Promise<string> {
		return uiOnly
			? this.adb.openStandaloneConfigUi(serial, packageName)
			: this.adb.launchApp(serial, packageName, { autoStartDebug });
	}

	async grantPermissions(serial: string, packageName: string): Promise<string[]> {
		return this.adb.grantCommonPermissions(serial, packageName);
	}

	async installApk(serial: string, apkPath: string): Promise<string> {
		return this.adb.installApk(serial, apkPath);
	}

	async listRemoteProjects(serial: string): Promise<RemoteProjectEntry[]> {
		return this.adb.listRemoteProjects(serial);
	}

	async pullFile(serial: string, remotePath: string, localPath: string): Promise<void> {
		await this.adb.pullFile(serial, remotePath, localPath);
	}

	async getActiveLogcatSerial(): Promise<string | undefined> {
		return this.adb.activeLogcatSerial;
	}

	async toggleLogcat(serial: string): Promise<{ started: boolean }> {
		if (this.adb.activeLogcatSerial === serial) {
			this.adb.stopLogcat();
			this._onDidReceiveLogcat.fire(`--- Logcat 已停止 (${serial}) ---`);
			return { started: false };
		}
		this._onDidReceiveLogcat.fire(`--- 开始捕获 ${serial} Logcat ---`);
		this.adb.startLogcat(
			serial,
			line => this._onDidReceiveLogcat.fire(line),
			() => this._onDidReceiveLogcat.fire(`--- Logcat 已结束 (${serial}) ---`)
		);
		return { started: true };
	}

	override dispose(): void {
		for (const token of this.connectTokens.values()) {
			token.cancelled = true;
		}
		this.connectTokens.clear();
		this.gradleRunner.cancel();
		this.adb.stopLogcat();
		for (const id of Array.from(this.sessions.keys())) {
			void this.disconnectDevice(id);
		}
		super.dispose();
	}
}
