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
	DEFAULT_DEBUG_PORT,
	DEFAULT_DEBUG_TOKEN,
	DEFAULT_EXCLUDE_PATTERNS,
	ERR_AGENT_APK_NOT_FOUND,
	mergeExcludePatterns,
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
import { luaQuote } from '../common/luaString.js';
import { AdbManager, toRemoteProjectDirName } from './adbManager.js';
import { IntegrityError, findMatchingTemplate, listAvailableTemplates, repackageStandaloneApk, resolveBundledAgent } from './apkRepackager.js';
import { AuthError, AutoLuaDebugClient } from './debugClient.js';
import { DiscoveredDevice, discoverLanDevices } from './discovery.js';
import { GradleRunner, findNewestApk } from './gradleRunner.js';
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
import { assertSafePathSegment, assertValidPackageName, isPathInside, resolveInside, shQuote } from './shellUtil.js';
import { getBundledResourceDirs } from './toolPaths.js';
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

/** Studio user-data dir (product.json `dataFolderName`); always an allowed root for the file APIs. */
const STUDIO_DATA_DIR = path.join(os.homedir(), '.autolua2-studio');
/** Studio scratch dir under the OS temp dir; always an allowed root for the file APIs. */
const STUDIO_TEMP_DIR = path.join(os.tmpdir(), 'autolua2-studio');
/** Image types `readFileBase64` may read (still requires allowed root or user-selected grant). */
const READABLE_IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.webp', '.gif', '.ico']);
/** Image types `savePngBase64` may write. */
const WRITABLE_IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg']);
const MAX_USER_SELECTED_PATHS = 256;
const MAX_BUILT_APK_PATHS = 64;
const MAX_TEXT_FILE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_FILE_BYTES = 32 * 1024 * 1024;

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function pathKey(canonicalPath: string): string {
	return process.platform === 'win32' ? canonicalPath.toLowerCase() : canonicalPath;
}

function isSameCanonicalPath(a: string, b: string): boolean {
	return pathKey(a) === pathKey(b);
}

function isCanonicalInside(root: string, child: string): boolean {
	return isSameCanonicalPath(root, child) || isPathInside(root, child);
}

/**
 * Canonicalizes `targetPath` via `fs.realpath`, or for not-yet-existing targets walks up to the
 * nearest existing ancestor, resolves its `realpath`, and re-appends the remaining segments.
 * Defeats symlink escapes for both reads and not-yet-created write targets.
 */
async function canonicalizePath(targetPath: string): Promise<string> {
	if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
		throw new Error('无效的文件路径。');
	}
	let current = path.resolve(targetPath);
	const tail: string[] = [];
	for (let depth = 0; depth < 64; depth++) {
		try {
			const real = await fs.realpath(current);
			return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== 'ENOENT' && code !== 'ENOTDIR') {
				throw new Error(`无法解析路径 ${targetPath}: ${errorMessage(err)}`);
			}
			const parent = path.dirname(current);
			if (parent === current) {
				return tail.length > 0 ? path.join(current, ...tail.reverse()) : current;
			}
			tail.push(path.basename(current));
			current = parent;
		}
	}
	throw new Error(`路径层级过深: ${targetPath}`);
}

function canonicalizePathSyncBestEffort(targetPath: string): string {
	const resolved = path.resolve(targetPath);
	try {
		return fsSync.realpathSync(resolved);
	} catch {
		return resolved;
	}
}

function isPngOrJpegBuffer(buf: Buffer): boolean {
	if (buf.length >= 8
		&& buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
		&& buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
		return true;
	}
	if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
		return true;
	}
	return false;
}

async function readTextFileCapped(canonicalPath: string, maxBytes: number): Promise<string> {
	const st = await fs.stat(canonicalPath);
	if (!st.isFile()) {
		throw new Error(`目标不是常规文件: ${canonicalPath}`);
	}
	if (st.size > maxBytes) {
		throw new Error(`文件过大 (${(st.size / 1024 / 1024).toFixed(2)} MiB)，超过上限 ${(maxBytes / 1024 / 1024).toFixed(0)} MiB。`);
	}
	return fs.readFile(canonicalPath, 'utf8');
}

/** True if `rel` is a safe relative POSIX path inside a remote directory (no `..`, absolute or control chars). */
function isSafeRemoteRelPath(rel: string): boolean {
	if (typeof rel !== 'string' || !rel || rel.startsWith('/') || rel.includes('\\')) {
		return false;
	}
	for (let i = 0; i < rel.length; i++) {
		const c = rel.charCodeAt(i);
		if (c < 0x20 || c === 0x7f) {
			return false;
		}
	}
	return rel.split('/').every(seg => seg !== '' && seg !== '.' && seg !== '..');
}

function isAuthFailureError(err: unknown): boolean {
	if (err instanceof AuthError) {
		return true;
	}
	const msg = errorMessage(err);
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
		defaultPort: DEFAULT_DEBUG_PORT,
		defaultToken: DEFAULT_DEBUG_TOKEN,
		adbPath: '',
		engineRepoPath: '',
		agentApkPath: '',
		fullApkPath: '',
		autoGrantPermissionsOnConnect: false,
		autoUpgradeAgent: true,
		screenshotMethod: 'auto',
		excludePatterns: [...DEFAULT_EXCLUDE_PATTERNS],
	};

	private disposed = false;
	private activeProjectRoot: string | undefined;
	private savedDevices: SavedDeviceConfig[] = [];
	private readonly workspaceRoots = new Map<string, string>();
	private readonly knownProjectRoots = new Map<string, string>();
	private readonly userSelectedPaths = new Map<string, { path: string; isDir: boolean }>();
	private readonly builtApkPaths = new Map<string, string>();
	private readonly discoveredDevices = new Map<string, DiscoveredDevice>();
	private adbDevices = new Map<string, AdbDeviceInfo>();
	private readonly sessions = new Map<string, ActiveSession>();
	private readonly uiSessions = new Map<string, AutoLuaUiDebugClient>();
	private readonly interceptEnabled = new Set<string>();
	private readonly pendingIntercepts = new Map<string, (data: Buffer) => void>();
	private readonly connectTokens = new Map<string, { cancelled: boolean }>();
	private readonly deviceGen = new Map<string, number>();
	private readonly inFlightConnects = new Map<string, Promise<void>>();
	private readonly inFlightClients = new Map<string, AutoLuaDebugClient>();
	private readonly uiGen = new Map<string, number>();
	private readonly inFlightUiConnects = new Map<string, Promise<void>>();
	private readonly inFlightUiClients = new Map<string, AutoLuaUiDebugClient>();
	private readonly gradleRunner = new GradleRunner();
	private templateBuildAbort: AbortController | undefined;
	private readonly adb: AdbManager;

	constructor() {
		super();
		this.adb = new AdbManager(() => this.resolveAdbExecutable());
	}

	private log(level: 'info' | 'warn' | 'error', message: string): void {
		if (this.disposed) {
			return;
		}
		this._onDidReceiveServiceLog.fire({ level, message });
	}

	private async addCanonicalRoot(target: Map<string, string>, rawPath: string): Promise<void> {
		if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
			return;
		}
		try {
			const canonical = await canonicalizePath(rawPath);
			target.set(pathKey(canonical), canonical);
		} catch {
			// ignore unresolvable roots
		}
	}

	private async registerProjectRoot(rootPath: string | undefined): Promise<void> {
		if (rootPath) {
			await this.addCanonicalRoot(this.knownProjectRoots, rootPath);
		}
	}

	private grantUserSelectedPath(canonical: string, isDir: boolean): void {
		const key = pathKey(canonical);
		const prev = this.userSelectedPaths.get(key);
		if (prev) {
			this.userSelectedPaths.delete(key);
			this.userSelectedPaths.set(key, { path: canonical, isDir: prev.isDir || isDir });
		} else {
			this.userSelectedPaths.set(key, { path: canonical, isDir });
		}
		while (this.userSelectedPaths.size > MAX_USER_SELECTED_PATHS) {
			const oldest = this.userSelectedPaths.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this.userSelectedPaths.delete(oldest);
		}
	}

	private recordAllowedBuiltApk(apkPath: string): void {
		const canonical = canonicalizePathSyncBestEffort(apkPath);
		const key = pathKey(canonical);
		this.builtApkPaths.delete(key);
		this.builtApkPaths.set(key, canonical);
		while (this.builtApkPaths.size > MAX_BUILT_APK_PATHS) {
			const oldest = this.builtApkPaths.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this.builtApkPaths.delete(oldest);
		}
	}

	private async isCanonicalPathAllowed(canonicalTarget: string): Promise<boolean> {
		for (const fixed of [STUDIO_DATA_DIR, STUDIO_TEMP_DIR]) {
			try {
				const fixedCanon = await canonicalizePath(fixed);
				if (isCanonicalInside(fixedCanon, canonicalTarget)) {
					return true;
				}
			} catch {
				// ignore
			}
		}
		for (const root of this.workspaceRoots.values()) {
			if (isCanonicalInside(root, canonicalTarget)) {
				return true;
			}
		}
		for (const root of this.knownProjectRoots.values()) {
			if (isCanonicalInside(root, canonicalTarget)) {
				return true;
			}
		}
		for (const entry of this.userSelectedPaths.values()) {
			if (entry.isDir ? isCanonicalInside(entry.path, canonicalTarget) : isSameCanonicalPath(entry.path, canonicalTarget)) {
				return true;
			}
		}
		return false;
	}

	private async assertPathAllowed(targetPath: string, actionLabel: string): Promise<string> {
		const canonical = await canonicalizePath(targetPath);
		if (!(await this.isCanonicalPathAllowed(canonical))) {
			throw new Error(`拒绝${actionLabel}：路径不在允许的工作区、项目目录或用户已选择路径内 (${targetPath})`);
		}
		return canonical;
	}

	private async assertAllowedApkPath(apkPath: string): Promise<string> {
		const canonical = await canonicalizePath(apkPath);
		if (path.extname(canonical).toLowerCase() !== '.apk') {
			throw new Error(`拒绝安装非 APK 文件: ${apkPath}`);
		}
		const st = await fs.stat(canonical);
		if (!st.isFile()) {
			throw new Error(`APK 路径不是常规文件: ${apkPath}`);
		}
		if (await this.isCanonicalPathAllowed(canonical)) {
			return canonical;
		}
		if (this.builtApkPaths.has(pathKey(canonical))) {
			return canonical;
		}
		for (const configured of [this.settings.agentApkPath, this.settings.fullApkPath]) {
			const trimmed = configured?.trim();
			if (trimmed) {
				try {
					if (isSameCanonicalPath(await canonicalizePath(trimmed), canonical)) {
						return canonical;
					}
				} catch {
					// ignore
				}
			}
		}
		const extraApkRoots = [
			this.settings.engineRepoPath.trim(),
			...getBundledResourceDirs(),
		].filter(Boolean);
		for (const root of extraApkRoots) {
			try {
				if (isCanonicalInside(await canonicalizePath(root), canonical)) {
					return canonical;
				}
			} catch {
				// ignore
			}
		}
		throw new Error(`拒绝安装 APK：路径不在允许的目录或用户已选择路径内 (${apkPath})`);
	}

	async allowUserSelectedPaths(paths: readonly string[]): Promise<void> {
		for (const raw of paths) {
			if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) {
				continue;
			}
			let canonical: string;
			try {
				canonical = await canonicalizePath(raw);
			} catch {
				continue;
			}
			let isDir = false;
			try {
				const st = await fs.stat(canonical);
				isDir = st.isDirectory();
			} catch {
				// Save-dialog destination may not exist yet -> exact file grant.
				isDir = false;
			}
			this.grantUserSelectedPath(canonical, isDir);
		}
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
		return mergeExcludePatterns(this.settings.excludePatterns);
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
				unverified: disc.unverified,
			});
		}

		return list;
	}

	private emitDevices(): ManagedDevice[] {
		if (this.disposed) {
			return [];
		}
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
		await this.registerProjectRoot(activeProjectRoot);
		this.savedDevices = [...savedDevices];
		this.emitDevices();
	}

	async setActiveProjectRoot(rootPath: string | undefined): Promise<void> {
		this.activeProjectRoot = rootPath;
		await this.registerProjectRoot(rootPath);
	}

	async setSavedDevices(savedDevices: SavedDeviceConfig[]): Promise<ManagedDevice[]> {
		this.savedDevices = [...savedDevices];
		return this.emitDevices();
	}

	async getDefaultDocumentsDir(): Promise<string> {
		return path.join(os.homedir(), 'Documents');
	}

	async resolveEngineRepoPath(_projectRoot?: string): Promise<string | undefined> {
		const configured = this.settings.engineRepoPath.trim();
		if (configured && (fsSync.existsSync(path.join(configured, 'gradlew.bat')) || fsSync.existsSync(path.join(configured, 'gradlew')))) {
			return configured;
		}
		// Never auto-discover an engine repo from a project sibling dir or process.cwd() — a cloned
		// untrusted repository could plant a malicious gradlew. Only fall back to the user's own
		// ~/Documents/autolua2 checkout.
		const userDocsRepo = path.join(os.homedir(), 'Documents', 'autolua2');
		if (fsSync.existsSync(path.join(userDocsRepo, 'build_standalone.bat')) || fsSync.existsSync(path.join(userDocsRepo, 'gradlew'))) {
			return userDocsRepo;
		}
		return undefined;
	}

	async resolveAgentApkPath(projectRoot?: string): Promise<string | undefined> {
		const configured = (this.settings.agentApkPath || this.settings.fullApkPath || '').trim();
		if (configured && fsSync.existsSync(configured) && fsSync.statSync(configured).isFile()) {
			return configured;
		}
		const repo = await this.resolveEngineRepoPath(projectRoot ?? this.activeProjectRoot);
		// Let IntegrityError propagate so a tampered bundled APK is never silently bypassed.
		const bundled = resolveBundledAgent(repo);
		if (bundled) {
			return bundled.fullPath;
		}
		if (repo) {
			const dirs = [
				path.join(repo, 'app', 'build', 'outputs', 'apk', 'agent', 'debug'),
				path.join(repo, 'app', 'build', 'outputs', 'apk', 'agent', 'release'),
			];
			for (const dir of dirs) {
				const found = findNewestApk(dir);
				if (found) {
					return found;
				}
			}
		}
		return undefined;
	}

	async getStandalonePackageId(projectName: string): Promise<string> {
		return toStandalonePackageId(projectName);
	}

	async scanProjects(workspaceRoots: string[], externalPaths: string[]): Promise<AutoLuaProject[]> {
		this.workspaceRoots.clear();
		for (const root of workspaceRoots) {
			await this.addCanonicalRoot(this.workspaceRoots, root);
		}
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
		this.knownProjectRoots.clear();
		await this.registerProjectRoot(this.activeProjectRoot);
		for (const proj of map.values()) {
			await this.registerProjectRoot(proj.rootPath);
		}
		return Array.from(map.values()).sort((a, b) => {
			if (a.source !== b.source) {
				return a.source === 'workspace' ? -1 : 1;
			}
			return a.name.localeCompare(b.name);
		});
	}

	async loadProject(dirPath: string, source: 'workspace' | 'external'): Promise<AutoLuaProject | undefined> {
		const proj = await loadProjectFromDir(dirPath, source);
		if (proj) {
			await this.registerProjectRoot(proj.rootPath);
		}
		return proj;
	}

	async createProject(parentDir: string, kind: ProjectTemplateKind, name: string, version: string, description: string): Promise<string> {
		const trimmedName = assertSafePathSegment(name.trim());
		if (/[:*?"<>|\r\n]/.test(trimmedName)) {
			throw new Error(`非法的项目名称: ${JSON.stringify(name)}`);
		}
		const canonicalParent = await this.assertPathAllowed(parentDir, '创建项目');
		const targetDir = resolveInside(canonicalParent, trimmedName);
		const created = await createProjectOnDisk(targetDir, kind, trimmedName, version, description, AUTOLUA2_LUA_TYPES_DTS);
		await this.registerProjectRoot(created);
		this.log('info', `已创建项目: ${trimmedName} (${created})`);
		return created;
	}

	async updatePackageMeta(rootPath: string, patch: Partial<Pick<AutoLuaPackageJson, 'name' | 'version' | 'description'>>): Promise<void> {
		const canonicalRoot = await this.assertPathAllowed(rootPath, '更新 package.json');
		const pkgPath = await canonicalizePath(path.join(canonicalRoot, 'package.json'));
		if (!isCanonicalInside(canonicalRoot, pkgPath)) {
			throw new Error('package.json 指向项目目录之外。');
		}
		const existing = JSON.parse(await readTextFileCapped(pkgPath, MAX_TEXT_FILE_BYTES)) as AutoLuaPackageJson;
		const updated: AutoLuaPackageJson = { ...existing, ...patch };
		await fs.writeFile(pkgPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
	}

	async updatePackageJson(rootPath: string, fullPkg: AutoLuaPackageJson): Promise<void> {
		const canonicalRoot = await this.assertPathAllowed(rootPath, '写入 package.json');
		const pkgPath = await canonicalizePath(path.join(canonicalRoot, 'package.json'));
		if (!isCanonicalInside(canonicalRoot, pkgPath)) {
			throw new Error('package.json 指向项目目录之外。');
		}
		await fs.writeFile(pkgPath, `${JSON.stringify(fullPkg, null, 2)}\n`, 'utf8');
	}

	async bumpVersion(rootPath: string, currentVersion: string): Promise<string> {
		const next = bumpPatchVersion(currentVersion);
		await this.updatePackageMeta(rootPath, { version: next });
		return next;
	}

	async validateProject(rootPath: string) {
		const canonicalRoot = await this.assertPathAllowed(rootPath, '校验项目');
		return validateProject(canonicalRoot, this.getExcludePatterns());
	}

	async exportZip(rootPath: string, projectName: string, projectVersion: string, destZipPath: string): Promise<{ fileCount: number; bytes: number; stamp: string }> {
		const canonicalRoot = await this.assertPathAllowed(rootPath, '导出项目 ZIP');
		const canonicalDest = await this.assertPathAllowed(destZipPath, '保存 ZIP 文件');
		const packaged = await packageProjectToZip(canonicalRoot, this.getExcludePatterns(), projectName, projectVersion);
		await fs.mkdir(path.dirname(canonicalDest), { recursive: true });
		await fs.writeFile(canonicalDest, packaged.buffer);
		this.log('info', `已导出 ZIP: ${canonicalDest} (${packaged.files.length} 个文件, ${(packaged.buffer.length / 1024).toFixed(1)} KB, stamp=${packaged.stamp.slice(0, 12)})`);
		return { fileCount: packaged.files.length, bytes: packaged.buffer.length, stamp: packaged.stamp };
	}

	async installLuaTypes(rootPath: string): Promise<string> {
		const canonicalRoot = await this.assertPathAllowed(rootPath, '安装 LuaLS 类型');
		const typesDir = await canonicalizePath(path.join(canonicalRoot, 'types'));
		if (!isCanonicalInside(canonicalRoot, typesDir)) {
			throw new Error('types 目录指向项目目录之外。');
		}
		await fs.mkdir(typesDir, { recursive: true });
		const target = await canonicalizePath(path.join(typesDir, 'autolua2.d.lua'));
		if (!isCanonicalInside(canonicalRoot, target)) {
			throw new Error('autolua2.d.lua 指向项目目录之外。');
		}
		await fs.writeFile(target, AUTOLUA2_LUA_TYPES_DTS, 'utf8');

		const luarcPath = await canonicalizePath(path.join(canonicalRoot, '.luarc.json'));
		if (!isCanonicalInside(canonicalRoot, luarcPath)) {
			throw new Error('.luarc.json 指向项目目录之外。');
		}
		try {
			const existing = JSON.parse(await readTextFileCapped(luarcPath, MAX_TEXT_FILE_BYTES)) as Record<string, unknown>;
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
		const canonical = await this.assertPathAllowed(dirPath, '读取目录');
		try {
			const entries = await fs.readdir(canonical, { withFileTypes: true });
			const filtered = entries.filter(e => !IGNORED_TREE_NAMES.has(e.name));
			filtered.sort((a, b) => {
				if (a.isDirectory() !== b.isDirectory()) {
					return a.isDirectory() ? -1 : 1;
				}
				return a.name.localeCompare(b.name);
			});
			return filtered.map(e => ({
				name: e.name,
				fullPath: path.join(canonical, e.name),
				isDir: e.isDirectory(),
			}));
		} catch {
			return [];
		}
	}

	async createLuaFile(rootPath: string, relativePath: string): Promise<string> {
		const canonicalRoot = await this.assertPathAllowed(rootPath, '创建 Lua 文件');
		const norm = relativePath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
		if (!norm) {
			throw new Error('文件路径不能为空。');
		}
		const withExt = norm.endsWith('.lua') ? norm : `${norm}.lua`;
		const segments = withExt.split('/');
		for (const seg of segments) {
			assertSafePathSegment(seg);
		}
		const full = resolveInside(canonicalRoot, path.join(...segments));
		const canonicalFull = await canonicalizePath(full);
		if (!isCanonicalInside(canonicalRoot, canonicalFull)) {
			throw new Error(`路径越界: ${relativePath}`);
		}
		await fs.mkdir(path.dirname(canonicalFull), { recursive: true });
		if (!fsSync.existsSync(canonicalFull)) {
			const isModule = withExt.startsWith('src/libs/');
			const baseName = path.basename(withExt);
			const commentPath = withExt.replace(/[\r\n\u2028\u2029]+/g, ' ');
			const content = isModule
				? `local M = {}\n\nfunction M.hello()\n    print(${luaQuote(`hello from ${baseName}`)})\nend\n\nreturn M\n`
				: `-- ${commentPath}\nprint(${luaQuote(`running ${baseName}`)})\n`;
			await fs.writeFile(canonicalFull, content, 'utf8');
		}
		return canonicalFull;
	}

	async readTextFile(filePath: string): Promise<string> {
		const canonical = await this.assertPathAllowed(filePath, '读取文本文件');
		return readTextFileCapped(canonical, MAX_TEXT_FILE_BYTES);
	}

	async writeTextFile(filePath: string, content: string): Promise<void> {
		const canonical = await this.assertPathAllowed(filePath, '写入文本文件');
		if (Buffer.byteLength(content, 'utf8') > MAX_TEXT_FILE_BYTES) {
			throw new Error(`写入内容过大，超过上限 ${(MAX_TEXT_FILE_BYTES / 1024 / 1024).toFixed(0)} MiB。`);
		}
		await fs.mkdir(path.dirname(canonical), { recursive: true });
		await fs.writeFile(canonical, content, 'utf8');
	}

	async fileExists(filePath: string): Promise<boolean> {
		const canonical = await this.assertPathAllowed(filePath, '检查文件是否存在');
		try {
			await fs.access(canonical);
			return true;
		} catch {
			return false;
		}
	}

	async readFeatureLibrary(filePath: string): Promise<string> {
		const canonical = await this.assertPathAllowed(filePath, '读取特征库');
		try {
			return await readTextFileCapped(canonical, MAX_TEXT_FILE_BYTES);
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
				return '[]';
			}
			throw err;
		}
	}

	async writeFeatureLibrary(filePath: string, jsonText: string): Promise<void> {
		const canonical = await this.assertPathAllowed(filePath, '写入特征库');
		if (Buffer.byteLength(jsonText, 'utf8') > MAX_TEXT_FILE_BYTES) {
			throw new Error(`特征库内容过大，超过上限 ${(MAX_TEXT_FILE_BYTES / 1024 / 1024).toFixed(0)} MiB。`);
		}
		await fs.mkdir(path.dirname(canonical), { recursive: true });
		await fs.writeFile(canonical, jsonText, 'utf8');
	}

	async savePngBase64(destPath: string, base64Data: string): Promise<void> {
		const canonical = await this.assertPathAllowed(destPath, '保存图片');
		const ext = path.extname(canonical).toLowerCase();
		if (!WRITABLE_IMAGE_EXT.has(ext)) {
			throw new Error(`不允许写入该图片扩展名: ${ext || '(无扩展名)'}（仅支持 .png/.jpg/.jpeg）`);
		}
		const cleaned = base64Data.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
		if (cleaned.length > Math.ceil(MAX_IMAGE_FILE_BYTES * 4 / 3) + 16) {
			throw new Error(`图片数据过大，超过上限 ${(MAX_IMAGE_FILE_BYTES / 1024 / 1024).toFixed(0)} MiB。`);
		}
		const buf = Buffer.from(cleaned, 'base64');
		if (buf.length === 0 || buf.length > MAX_IMAGE_FILE_BYTES) {
			throw new Error(`图片数据无效或超过上限 ${(MAX_IMAGE_FILE_BYTES / 1024 / 1024).toFixed(0)} MiB。`);
		}
		if (!isPngOrJpegBuffer(buf)) {
			throw new Error('图片数据格式无效（仅允许有效的 PNG 或 JPEG 内容）。');
		}
		await fs.mkdir(path.dirname(canonical), { recursive: true });
		await fs.writeFile(canonical, buf);
	}

	async readFileBase64(filePath: string): Promise<string> {
		const canonical = await this.assertPathAllowed(filePath, '读取图片');
		const ext = path.extname(canonical).toLowerCase();
		if (!READABLE_IMAGE_EXT.has(ext)) {
			throw new Error(`不允许读取该文件类型: ${ext || '(无扩展名)'}（仅支持图片文件）`);
		}
		const st = await fs.stat(canonical);
		if (!st.isFile()) {
			throw new Error(`目标不是常规文件: ${filePath}`);
		}
		if (st.size > MAX_IMAGE_FILE_BYTES) {
			throw new Error(`图片文件过大 (${(st.size / 1024 / 1024).toFixed(2)} MiB)，超过上限 ${(MAX_IMAGE_FILE_BYTES / 1024 / 1024).toFixed(0)} MiB。`);
		}
		return (await fs.readFile(canonical)).toString('base64');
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
					if (this.disposed) {
						return;
					}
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
		assertValidPackageName(packageName);
		return this.adb.isPackageInstalled(serial, packageName);
	}

	async hasOverlayPermission(serial: string, packageName: string): Promise<boolean> {
		assertValidPackageName(packageName);
		return this.adb.hasOverlayPermission(serial, packageName);
	}

	private bumpDeviceGen(deviceId: string): number {
		const next = (this.deviceGen.get(deviceId) ?? 0) + 1;
		this.deviceGen.set(deviceId, next);
		const inflight = this.inFlightClients.get(deviceId);
		if (inflight) {
			this.inFlightClients.delete(deviceId);
			inflight.dispose();
		}
		return next;
	}

	private bumpUiGen(deviceId: string): number {
		const next = (this.uiGen.get(deviceId) ?? 0) + 1;
		this.uiGen.set(deviceId, next);
		const inflight = this.inFlightUiClients.get(deviceId);
		if (inflight) {
			this.inFlightUiClients.delete(deviceId);
			inflight.dispose();
		}
		return next;
	}

	private clearInterceptsForDevice(deviceId: string, sendQuit: boolean): void {
		this.interceptEnabled.delete(deviceId);
		const prefix = `${deviceId}:`;
		for (const [key, reply] of Array.from(this.pendingIntercepts.entries())) {
			if (key.startsWith(prefix)) {
				this.pendingIntercepts.delete(key);
				if (sendQuit) {
					try {
						reply(Buffer.from('q', 'utf8'));
					} catch {
						// ignore reply failure on closing socket
					}
				}
			}
		}
	}

	private async teardownCurrentSessions(deviceId: string): Promise<void> {
		this.clearInterceptsForDevice(deviceId, false);
		const ui = this.uiSessions.get(deviceId);
		if (ui) {
			this.uiSessions.delete(deviceId);
			ui.dispose();
		}
		const session = this.sessions.get(deviceId);
		if (session) {
			this.sessions.delete(deviceId);
			session.client.dispose();
			if (session.forwardedLocalPort && session.adbSerial) {
				await this.adb.removeForward(session.adbSerial, session.forwardedLocalPort).catch(() => undefined);
			}
		}
	}

	private async disconnectOwnedSession(deviceId: string, session: ActiveSession): Promise<void> {
		const wasActive = this.sessions.get(deviceId) === session;
		if (wasActive) {
			this.sessions.delete(deviceId);
			this.clearInterceptsForDevice(deviceId, false);
		}
		session.client.dispose();
		if (session.forwardedLocalPort && session.adbSerial) {
			await this.adb.removeForward(session.adbSerial, session.forwardedLocalPort).catch(() => undefined);
		}
		if (wasActive) {
			this.emitDevices();
		}
	}

	async connectDevice(deviceId: string, options?: { useAdbForward?: boolean; host?: string; port?: number; token?: string; timeoutMs?: number; quiet?: boolean }): Promise<ManagedDevice> {
		const { device } = await this.connectDeviceInternal(deviceId, options);
		return device;
	}

	private async connectDeviceInternal(
		deviceId: string,
		options?: { useAdbForward?: boolean; host?: string; port?: number; token?: string; timeoutMs?: number; quiet?: boolean }
	): Promise<{ device: ManagedDevice; session: ActiveSession }> {
		if (this.disposed) {
			throw new Error('后端服务已释放。');
		}
		const myGen = this.bumpDeviceGen(deviceId);
		const prevInFlight = this.inFlightConnects.get(deviceId);
		let releaseLock!: () => void;
		const myLock = new Promise<void>(resolve => { releaseLock = resolve; });
		const chained = (prevInFlight ?? Promise.resolve()).then(() => myLock);
		this.inFlightConnects.set(deviceId, chained);

		try {
			if (prevInFlight) {
				await prevInFlight.catch(() => undefined);
			}
			if (this.disposed || this.deviceGen.get(deviceId) !== myGen) {
				throw new Error('设备连接已被取消。');
			}

			const device = this.findDevice(deviceId);
			if (this.sessions.has(deviceId) || this.uiSessions.has(deviceId)) {
				this.bumpUiGen(deviceId);
				await this.teardownCurrentSessions(deviceId);
				if (this.disposed || this.deviceGen.get(deviceId) !== myGen) {
					throw new Error('设备连接已被取消。');
				}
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
				if (this.disposed || this.deviceGen.get(deviceId) !== myGen) {
					await this.adb.removeForward(device.adbSerial, forwardedLocalPort).catch(() => undefined);
					throw new Error('设备连接已被取消。');
				}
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
			this.inFlightClients.set(deviceId, client);
			client.setResourceInterceptor((req, reply) => {
				if (!req.path.startsWith(DBG_RESOURCE_PREFIX) || !this.interceptEnabled.has(deviceId)) {
					return false;
				}
				this.pendingIntercepts.set(`${deviceId}:${req.id}`, reply);
				if (!this.disposed) {
					this._onDidReceiveDebugIntercept.fire({ deviceId, requestId: req.id, path: req.path });
				}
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
				if (this.disposed || this.sessions.get(deviceId)?.client !== client) {
					return;
				}
				this.log('info', `[${device.name}] 脚本状态变更: ${formatAleState(state)}`);
				this._onDidWorkerStateChange.fire({ deviceId, state });
				this.emitDevices();
			});
			client.on('log', (entry: LogEntry) => {
				if (this.disposed || this.sessions.get(deviceId)?.client !== client) {
					return;
				}
				this._onDidReceiveScriptLog.fire({ deviceId, deviceName: device.name, entry });
			});
			client.on('warning', (msg: string) => {
				if (!this.disposed) {
					this.log('warn', `[${device.name}] ${msg}`);
				}
			});
			client.on('error', (err: Error) => {
				if (!this.disposed && (!quiet || connectedOnce)) {
					this.log('error', `[${device.name}] 调试连接异常: ${err.message}`);
				}
			});
			client.on('disconnected', (reason?: string) => {
				if (this.sessions.get(deviceId)?.client === client) {
					this.sessions.delete(deviceId);
					this.clearInterceptsForDevice(deviceId, false);
					client.dispose();
					if (forwardedLocalPort && device.adbSerial) {
						void this.adb.removeForward(device.adbSerial, forwardedLocalPort).catch(() => undefined);
					}
					if (!this.disposed) {
						this.log('info', `[${device.name}] 调试连接已断开 (${reason ?? 'unknown'})`);
						this._onDidWorkerStateChange.fire({ deviceId, state: AleState.Idle });
						this.emitDevices();
					}
				}
			});

			try {
				await client.connect(targetHost, targetPort, token, timeoutMs);
			} catch (err) {
				if (this.inFlightClients.get(deviceId) === client) {
					this.inFlightClients.delete(deviceId);
				}
				client.dispose();
				if (forwardedLocalPort && device.adbSerial) {
					await this.adb.removeForward(device.adbSerial, forwardedLocalPort).catch(() => undefined);
				}
				throw err;
			}

			if (this.inFlightClients.get(deviceId) === client) {
				this.inFlightClients.delete(deviceId);
			}
			if (this.disposed || this.deviceGen.get(deviceId) !== myGen) {
				client.dispose();
				if (forwardedLocalPort && device.adbSerial) {
					await this.adb.removeForward(device.adbSerial, forwardedLocalPort).catch(() => undefined);
				}
				throw new Error('设备连接已被取消。');
			}

			connectedOnce = true;
			this.sessions.set(deviceId, session);
			if (quiet && forwardedLocalPort && device.adbSerial) {
				this.log('info', `已建立 ADB 端口转发: ${device.adbSerial} tcp:${forwardedLocalPort} -> tcp:${remotePort}`);
			}
			this.log('info', `已连接到 [${device.name}] (${targetHost}:${targetPort})`);
			this.emitDevices();
			return { device: this.findDevice(deviceId), session };
		} finally {
			releaseLock();
			if (this.inFlightConnects.get(deviceId) === chained) {
				this.inFlightConnects.delete(deviceId);
			}
		}
	}

	async cancelAutoConnect(deviceId: string): Promise<void> {
		const token = this.connectTokens.get(deviceId);
		if (token) {
			token.cancelled = true;
		}
		this.bumpDeviceGen(deviceId);
	}

	private async checkAndMaybeGrantOverlay(serial: string, devName: string): Promise<boolean> {
		let hasOverlay: boolean;
		try {
			hasOverlay = await this.adb.hasOverlayPermission(serial, AGENT_APP_PACKAGE);
		} catch (err) {
			this.log('warn', `[${devName}] 检查悬浮窗权限失败: ${errorMessage(err)}`);
			hasOverlay = false;
		}
		if (!hasOverlay && this.settings.autoGrantPermissionsOnConnect) {
			try {
				const notes = await this.adb.grantCommonPermissions(serial, AGENT_APP_PACKAGE);
				this.log('info', `[${devName}] 已按设置自动授予权限: ${notes.join('; ')}`);
			} catch (err) {
				this.log('warn', `[${devName}] 自动授予权限失败: ${errorMessage(err)}`);
			}
			try {
				hasOverlay = await this.adb.hasOverlayPermission(serial, AGENT_APP_PACKAGE);
			} catch (err) {
				this.log('warn', `[${devName}] 授权后复查悬浮窗权限失败: ${errorMessage(err)}`);
				hasOverlay = false;
			}
		}
		return !hasOverlay;
	}

	private async sleepCancel(ms: number, token: { cancelled: boolean }): Promise<boolean> {
		const step = 150;
		let elapsed = 0;
		while (elapsed < ms) {
			if (token.cancelled || this.disposed) {
				return false;
			}
			await new Promise(r => setTimeout(r, Math.min(step, ms - elapsed)));
			elapsed += step;
		}
		return !token.cancelled && !this.disposed;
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
			if (!token.cancelled && !this.disposed) {
				this._onDidConnectProgress.fire({ deviceId, message });
			}
		};

		try {
			const dev = this.findDevice(deviceId);
			const useAdbForward = options?.useAdbForward ?? (dev.origin === 'adb' && Boolean(dev.adbSerial));
			if (!dev.adbSerial) {
				report('正在连接 TCP 调试服务...');
				try {
					const { device: connected, session } = await this.connectDeviceInternal(deviceId, { useAdbForward: false });
					if (token.cancelled || this.disposed) {
						await this.disconnectOwnedSession(deviceId, session);
						return { device: dev, installedNow: false, missingOverlay: false, cancelled: true };
					}
					return { device: connected, installedNow: false, missingOverlay: false };
				} catch (err) {
					if (token.cancelled || this.disposed) {
						return { device: dev, installedNow: false, missingOverlay: false, cancelled: true };
					}
					throw err;
				}
			}

			const serial = dev.adbSerial;
			report('检查 ADB 设备状态...');
			const adbState = await this.adb.getDeviceState(serial);
			if (token.cancelled || this.disposed) { return { device: dev, installedNow: false, missingOverlay: false, cancelled: true }; }
			if (adbState === 'unauthorized') {
				throw new Error('ADB 设备未授权，请在模拟器/手机上允许 USB 调试后重试。');
			}
			if (adbState !== 'device') {
				throw new Error(`ADB 设备当前不可用 (${adbState})，请确认模拟器已就绪并刷新设备列表。`);
			}

			report('检查 AutoLua2 Agent 安装状态...');
			const installed = await this.adb.isPackageInstalled(serial, AGENT_APP_PACKAGE);
			if (token.cancelled || this.disposed) { return { device: dev, installedNow: false, missingOverlay: false, cancelled: true }; }

			let installedNow = false;
			let upgradedNow = false;
			if (!installed) {
				const apkPath = options?.apkPath
					? await this.assertAllowedApkPath(options.apkPath)
					: await this.resolveAgentApkPath(options?.projectRoot);
				if (!apkPath) {
					throw new Error(`${ERR_AGENT_APK_NOT_FOUND}: 设备上未安装 AutoLua2 Agent，且未找到本地 APK。请在设置 autolua2.agentApkPath 中指定，或手动选择 APK 安装。`);
				}
				report(`未检测到 AutoLua2 Agent，正在自动安装 ${path.basename(apkPath)}...`);
				this.log('info', `[${dev.name}] 未检测到 ${AGENT_APP_PACKAGE}，正在自动安装: ${apkPath}`);
				const out = await this.adb.installApk(serial, apkPath);
				this.log('info', `[${dev.name}] 自动安装完成: ${out}`);
				installedNow = true;
				await this.inspectAdbDevice(serial).catch(() => undefined);
				if (token.cancelled || this.disposed) { return { device: dev, installedNow, missingOverlay: false, cancelled: true }; }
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
								this.log('warn', `[${dev.name}] 自动升级 Agent 失败，将继续使用当前已安装版本: ${errorMessage(upgradeErr)}`);
							}
							if (token.cancelled || this.disposed) { return { device: dev, installedNow, upgradedNow, missingOverlay: false, cancelled: true }; }
						}
					}
				}
				if (!upgradedNow) {
					report('正在尝试连接调试服务...');
					try {
						const { device: connected, session } = await this.connectDeviceInternal(deviceId, { useAdbForward, timeoutMs: 2500, quiet: true });
						if (token.cancelled || this.disposed) {
							await this.disconnectOwnedSession(deviceId, session);
							return { device: dev, installedNow: false, missingOverlay: false, cancelled: true };
						}
						const missingOverlay = await this.checkAndMaybeGrantOverlay(serial, dev.name);
						return { device: connected, installedNow: false, missingOverlay };
					} catch (err) {
						if (token.cancelled || this.disposed) {
							return { device: dev, installedNow: false, missingOverlay: false, cancelled: true };
						}
						if (isAuthFailureError(err)) {
							throw err;
						}
					}
				}
			}

			if (token.cancelled || this.disposed) { return { device: dev, installedNow, missingOverlay: false, cancelled: true }; }
			report('正在启动 AutoLua2 Agent 并拉起调试服务...');
			this.log('info', `[${dev.name}] 正在启动 ${AGENT_APP_PACKAGE} (AUTO_START_DEBUG)...`);
			await this.adb.launchApp(serial, AGENT_APP_PACKAGE, { autoStartDebug: true });

			const deadline = Date.now() + 45000;
			if (!(await this.sleepCancel(1500, token))) {
				return { device: dev, installedNow, missingOverlay: false, cancelled: true };
			}
			while (Date.now() < deadline) {
				if (token.cancelled || this.disposed) {
					return { device: dev, installedNow, missingOverlay: false, cancelled: true };
				}
				const remainSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
				report(`等待调试服务就绪 (${remainSec}s)，如模拟器弹出 Root 授权请点击「允许」...`);
				try {
					const { device: connected, session } = await this.connectDeviceInternal(deviceId, { useAdbForward, timeoutMs: 2500, quiet: true });
					if (token.cancelled || this.disposed) {
						await this.disconnectOwnedSession(deviceId, session);
						return { device: dev, installedNow, missingOverlay: false, cancelled: true };
					}
					const missingOverlay = await this.checkAndMaybeGrantOverlay(serial, dev.name);
					return { device: connected, installedNow, upgradedNow, missingOverlay };
				} catch (err) {
					if (token.cancelled || this.disposed) {
						return { device: dev, installedNow, missingOverlay: false, cancelled: true };
					}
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
		const token = this.connectTokens.get(deviceId);
		if (token) {
			token.cancelled = true;
		}
		this.bumpDeviceGen(deviceId);
		this.bumpUiGen(deviceId);
		await this.teardownCurrentSessions(deviceId);
		this.emitDevices();
	}

	async connectUiDebug(deviceId: string): Promise<void> {
		if (this.disposed) {
			throw new Error('后端服务已释放。');
		}
		const existing = this.uiSessions.get(deviceId);
		if (existing?.isConnected) {
			return;
		}
		const inflight = this.inFlightUiConnects.get(deviceId);
		if (inflight) {
			return inflight;
		}
		const myUiGen = this.bumpUiGen(deviceId);
		const promise = (async () => {
			const device = this.findDevice(deviceId);
			const session = this.sessions.get(deviceId);
			const host = session?.host ?? device.host;
			const port = session?.port ?? device.port ?? this.settings.defaultPort;
			if (!host) {
				throw new Error('请先连接设备（或通过 ADB 端口转发连接），再开启 UI 热重载调试。');
			}
			const uiClient = new AutoLuaUiDebugClient({ getProjectRoot: () => this.activeProjectRoot });
			this.inFlightUiClients.set(deviceId, uiClient);
			uiClient.on('log', (msg: { text: string; isError: boolean }) => {
				if (!this.disposed) {
					this.log(msg.isError ? 'error' : 'info', `[UI:${device.name}] ${msg.text}`);
				}
			});
			uiClient.on('error', (err: Error) => {
				if (!this.disposed) {
					this.log('error', `[UI:${device.name}] 异常: ${err.message}`);
				}
			});
			uiClient.on('disconnected', () => {
				if (this.uiSessions.get(deviceId) === uiClient) {
					this.uiSessions.delete(deviceId);
					uiClient.dispose();
					if (!this.disposed) {
						this.log('info', `[UI:${device.name}] UI 热重载会话已断开`);
						this.emitDevices();
					}
				}
			});
			try {
				await uiClient.connect(host, port, device.token ?? this.settings.defaultToken);
			} catch (err) {
				if (this.inFlightUiClients.get(deviceId) === uiClient) {
					this.inFlightUiClients.delete(deviceId);
				}
				uiClient.dispose();
				throw err;
			}
			if (this.inFlightUiClients.get(deviceId) === uiClient) {
				this.inFlightUiClients.delete(deviceId);
			}
			if (this.disposed || this.uiGen.get(deviceId) !== myUiGen) {
				uiClient.dispose();
				return;
			}
			const prevUi = this.uiSessions.get(deviceId);
			if (prevUi && prevUi !== uiClient) {
				prevUi.dispose();
			}
			this.uiSessions.set(deviceId, uiClient);
			this.log('info', `[UI:${device.name}] UI 热重载会话已建立`);
			this.emitDevices();
		})();
		this.inFlightUiConnects.set(deviceId, promise);
		try {
			await promise;
		} finally {
			if (this.inFlightUiConnects.get(deviceId) === promise) {
				this.inFlightUiConnects.delete(deviceId);
			}
		}
	}

	async disconnectUiDebug(deviceId: string): Promise<void> {
		this.bumpUiGen(deviceId);
		const ui = this.uiSessions.get(deviceId);
		if (ui) {
			this.uiSessions.delete(deviceId);
			ui.dispose();
			this.emitDevices();
		}
	}

	async reloadUi(deviceId: string, projectRoot: string, changedFile?: string): Promise<void> {
		const canonicalRoot = await this.assertPathAllowed(projectRoot, '热重载 UI');
		let canonicalChanged: string | undefined;
		if (changedFile) {
			canonicalChanged = await this.assertPathAllowed(changedFile, '热重载 UI 文件');
			if (!isCanonicalInside(canonicalRoot, canonicalChanged)) {
				throw new Error(`UI 热重载文件不在项目目录内: ${changedFile}`);
			}
		}
		const device = this.findDevice(deviceId);
		const uiClient = this.uiSessions.get(deviceId);
		if (!uiClient?.isConnected) {
			throw new Error('UI 热重载会话未连接');
		}
		await uiClient.pushAndReloadUi(canonicalRoot, device.port ?? this.settings.defaultPort, canonicalChanged);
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
			this.clearInterceptsForDevice(deviceId, true);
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
		const canonicalRoot = await this.assertPathAllowed(rootPath, 'ADB 热推项目');
		const device = this.findDevice(deviceId);
		if (!device.adbSerial) {
			throw new Error('该设备未关联 ADB 序列号，无法使用 ADB 推送。');
		}
		const targetPkg = assertValidPackageName(packageName.trim() || toStandalonePackageId(projectName));
		const res = await this.adb.deployProjectDirect({
			serial: device.adbSerial,
			packageName: targetPkg,
			localRoot: canonicalRoot,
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
		const canonicalRoot = await this.assertPathAllowed(rootPath, '增量同步 res/');
		const device = this.findDevice(deviceId);
		if (!device.adbSerial) {
			throw new Error('增量同步 res/ 需要设备关联 ADB 序列号。');
		}
		const serial = device.adbSerial;
		const targetPkg = assertValidPackageName(packageName.trim() || toStandalonePackageId(projectName));
		const safeName = toRemoteProjectDirName(projectName);
		const remoteRes = `/storage/emulated/0/Android/data/${targetPkg}/files/standalone/${safeName}/res`;
		const localRes = await canonicalizePath(path.join(canonicalRoot, 'res'));
		if (!isCanonicalInside(canonicalRoot, localRes) || !fsSync.existsSync(localRes)) {
			return { uploaded: 0, skipped: 0, deleted: 0 };
		}

		const localHashes = new Map<string, string>();
		const walkRes = async (dir: string): Promise<void> => {
			const entries = await fs.readdir(dir, { withFileTypes: true });
			for (const e of entries) {
				const full = path.join(dir, e.name);
				const rel = path.relative(localRes, full).replace(/\\/g, '/');
				if (!isSafeRemoteRelPath(rel) || rel === 'config.json' || rel.startsWith('presets/')) { continue; }
				if (e.isDirectory()) { await walkRes(full); }
				else if (e.isFile()) {
					const hash = crypto.createHash('sha256').update(await fs.readFile(full)).digest('hex');
					localHashes.set(rel, hash);
				}
			}
		};
		await walkRes(localRes);

		const remoteIndexRaw = await this.adb.shell(serial, `cat ${shQuote(`${remoteRes}/.res_hashes.json`)} 2>/dev/null || true`, 8000).catch(err => {
			this.log('warn', `[${device.name}] 读取远端资源索引失败，将执行全量上传: ${errorMessage(err)}`);
			return '';
		});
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
			await this.adb.shell(serial, `mkdir -p ${shQuote(remoteDir)}`, 8000);
			await this.adb.pushFile(serial, path.join(localRes, ...rel.split('/')), remoteFile);
			uploaded++;
		}
		for (const rel of Object.keys(remoteHashes)) {
			if (!localHashes.has(rel) && isSafeRemoteRelPath(rel) && rel !== 'config.json' && !rel.startsWith('presets/')) {
				try {
					await this.adb.shell(serial, `rm -f ${shQuote(`${remoteRes}/${rel}`)}`, 8000);
					deleted++;
				} catch (err) {
					this.log('warn', `[${device.name}] 删除远端过期资源失败 (${rel}): ${errorMessage(err)}`);
				}
			}
		}
		const tmpIdx = path.join(os.tmpdir(), `al2_res_hashes_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.json`);
		try {
			await fs.writeFile(tmpIdx, JSON.stringify(Object.fromEntries(localHashes), null, 2), 'utf8');
			await this.adb.shell(serial, `mkdir -p ${shQuote(remoteRes)}`, 8000);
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
		return Boolean(findLuacBinary());
	}

	async startGradleBuild(req: IAutoLua2BuildRequest): Promise<void> {
		if (this.gradleRunner.isRunning || this.templateBuildAbort) {
			throw new Error('当前已有正在进行的 APK 构建任务，请等待完成或先取消。');
		}
		await this.assertPathAllowed(req.projectRoot, '构建独立 APK');
		const repo = req.engineRepoPath?.trim() || await this.resolveEngineRepoPath(req.projectRoot);
		const mode = req.mode ?? 'auto';
		let matchedTemplate: ReturnType<typeof findMatchingTemplate>;
		try {
			matchedTemplate = mode !== 'gradle'
				? findMatchingTemplate({ release: req.release, abis: req.abis, includeOcr: req.includeOcr }, repo)
				: undefined;
		} catch (err) {
			if (err instanceof IntegrityError) {
				this.log('error', `[Build] 模板完整性校验失败: ${err.message}`);
			}
			throw err;
		}

		if (mode === 'template' || (mode === 'auto' && matchedTemplate)) {
			const abort = new AbortController();
			this.templateBuildAbort = abort;
			const allowedAssetPaths = new Set<string>();
			for (const entry of this.userSelectedPaths.values()) {
				if (!entry.isDir) {
					allowedAssetPaths.add(entry.path);
				}
			}
			const cmdLabel = `template-repackage --template=${matchedTemplate?.id ?? 'auto'} --project="${req.projectRoot}"`;
			this.log('info', `开始模板极速重打包 (${req.release ? 'Release' : 'Debug'}): ${req.projectRoot}`);
			if (!this.disposed) {
				this._onDidBuildEvent.fire({ type: 'start', command: cmdLabel });
			}
			void repackageStandaloneApk(
				{ ...req, engineRepoPath: repo },
				this.getExcludePatterns(),
				line => {
					if (!this.disposed) {
						this._onDidBuildEvent.fire({ type: 'stdout', line });
					}
				},
				req.signing,
				{ signal: abort.signal, allowedAssetPaths }
			).then(res => {
				this.recordAllowedBuiltApk(res.apkPath);
				if (this.disposed) {
					return;
				}
				if (req.release && res.signerMode === 'builtin-debug') {
					this.log('warn', '[Build] Release 构建使用了内置调试签名密钥，正式发布请配置自定义 Keystore 或 PEM 证书。');
				}
				const msg = `模板打包成功 (${(res.elapsedMs / 1000).toFixed(2)}s, ${(res.bytes / 1024 / 1024).toFixed(2)} MB): ${res.apkPath}`;
				this.log('info', `[Build] ${msg}`);
				this._onDidBuildEvent.fire({ type: 'done', exitCode: 0, apkPath: res.apkPath, message: msg });
			}, err => {
				if (this.disposed) {
					return;
				}
				if (abort.signal.aborted) {
					const msg = '模板打包已取消。';
					this.log('info', `[Build] ${msg}`);
					this._onDidBuildEvent.fire({ type: 'done', exitCode: -1, message: msg });
					return;
				}
				const msg = errorMessage(err);
				this.log('error', `[Build] ${msg}`);
				this._onDidBuildEvent.fire({ type: 'done', exitCode: 1, message: `模板打包失败: ${msg}` });
			}).finally(() => {
				if (this.templateBuildAbort === abort) {
					this.templateBuildAbort = undefined;
				}
			});
			return;
		}

		if (!repo) {
			throw new Error('未找到匹配的预置模板 APK，且未配置 autolua2 安卓源码仓库（含 gradlew）。请在设置 autolua2.engineRepoPath 中指定仓库路径，或放置模板到 resources/autolua2/templates/。');
		}
		this.log('info', `开始 Gradle 构建独立 APK (${req.release ? 'Release' : 'Debug'}): ${req.projectRoot}`);
		this.gradleRunner.start(repo, req, ev => {
			if (ev.type === 'done' && ev.apkPath) {
				this.recordAllowedBuiltApk(ev.apkPath);
			}
			if (this.disposed) {
				return;
			}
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
		this.templateBuildAbort?.abort();
		this.gradleRunner.cancel();
	}

	async isBuildRunning(): Promise<boolean> {
		return this.gradleRunner.isRunning || Boolean(this.templateBuildAbort);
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
					throw new Error(`协议 v2 抓取控件树失败: ${errorMessage(err)}`);
				}
				this.log('warn', `协议 v2 DumpNode 失败，自动回退 ADB uiautomator: ${errorMessage(err)}`);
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

	private async captureDebugScreenshotResult(
		session: ActiveSession,
		timeoutMs: number,
		debugOpts: { format: 'png' | 'jpeg'; quality?: number; maxWidth?: number }
	): Promise<IAutoLua2ScreenshotResult> {
		const resp = await session.client.captureScreenshotEx(timeoutMs, debugOpts);
		const isJpeg = resp.format === 1 || (resp.data.length >= 2 && resp.data[0] === 0xff && resp.data[1] === 0xd8);
		return {
			pngBase64: resp.data.toString('base64'),
			mimeType: isJpeg ? 'image/jpeg' : 'image/png',
			method: 'debug',
			bytes: resp.data.length,
			width: resp.width,
			height: resp.height,
		};
	}

	private async captureAdbScreenshotResult(serial: string): Promise<IAutoLua2ScreenshotResult> {
		const png = await this.adb.screencap(serial);
		return { pngBase64: png.toString('base64'), mimeType: 'image/png', method: 'adb', bytes: png.length };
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
				return await this.captureDebugScreenshotResult(session, wantJpeg ? 6000 : 10000, debugOpts);
			} catch (err) {
				if (mode === 'debug' || !device.adbSerial) {
					throw err;
				}
				this.log('warn', `调试协议截图失败，自动回退到 ADB 截图: ${errorMessage(err)}`);
			}
		}
		if (mode === 'debug') {
			throw new Error('当前设置为仅调试协议截图，但设备未连接调试服务。');
		}
		if (mode === 'adb') {
			if (!device.adbSerial) {
				throw new Error('当前设置为仅 ADB 截图，但设备未关联 ADB 序列号。');
			}
			return this.captureAdbScreenshotResult(device.adbSerial);
		}

		// In auto mode, prefer ADB screencap for lossless PNG over ADB forward, or off-loop debug JPEG/PNG over Wi-Fi.
		const preferAdb = Boolean(device.adbSerial) && (!session?.client.isConnected || Boolean(session.forwardedLocalPort));
		if (preferAdb && device.adbSerial) {
			try {
				return await this.captureAdbScreenshotResult(device.adbSerial);
			} catch (err) {
				if (!session?.client.isConnected) {
					throw err;
				}
				this.log('warn', `ADB 截图失败，自动回退到调试协议截图: ${errorMessage(err)}`);
			}
		}
		if (session?.client.isConnected) {
			try {
				return await this.captureDebugScreenshotResult(session, 10000, debugOpts);
			} catch (err) {
				if (!device.adbSerial || preferAdb) {
					throw err;
				}
				this.log('warn', `调试协议截图失败，自动回退到 ADB 截图: ${errorMessage(err)}`);
			}
		}
		if (device.adbSerial) {
			return this.captureAdbScreenshotResult(device.adbSerial);
		}
		throw new Error('无法截图：设备既未连接调试服务，也没有关联 ADB。');
	}

	async remoteTap(deviceId: string, x: number, y: number): Promise<string> {
		if (!Number.isFinite(x) || !Number.isFinite(y)) {
			throw new Error('无效的点击坐标。');
		}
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
		if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2) || !Number.isFinite(durationMs)) {
			throw new Error('无效的滑动参数。');
		}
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
		if (!Number.isFinite(keyCode)) {
			throw new Error('无效的按键码。');
		}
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
		assertValidPackageName(packageName);
		const msg = await this.adb.activateShellServer(serial, packageName);
		this.log('info', msg);
		return msg;
	}

	async launchApp(serial: string, packageName: string, uiOnly: boolean, autoStartDebug = false): Promise<string> {
		assertValidPackageName(packageName);
		return uiOnly
			? this.adb.openStandaloneConfigUi(serial, packageName)
			: this.adb.launchApp(serial, packageName, { autoStartDebug });
	}

	async grantPermissions(serial: string, packageName: string): Promise<string[]> {
		assertValidPackageName(packageName);
		return this.adb.grantCommonPermissions(serial, packageName);
	}

	async installApk(serial: string, apkPath: string): Promise<string> {
		const canonical = await this.assertAllowedApkPath(apkPath);
		return this.adb.installApk(serial, canonical);
	}

	async listRemoteProjects(serial: string): Promise<RemoteProjectEntry[]> {
		return this.adb.listRemoteProjects(serial);
	}

	async pullFile(serial: string, remotePath: string, localPath: string): Promise<void> {
		const canonicalLocal = await this.assertPathAllowed(localPath, '拉取设备文件');
		await this.adb.pullFile(serial, remotePath, canonicalLocal);
	}

	async getActiveLogcatSerial(): Promise<string | undefined> {
		return this.adb.activeLogcatSerial;
	}

	async toggleLogcat(serial: string): Promise<{ started: boolean }> {
		if (this.adb.activeLogcatSerial === serial) {
			this.adb.stopLogcat();
			if (!this.disposed) {
				this._onDidReceiveLogcat.fire(`--- Logcat 已停止 (${serial}) ---`);
			}
			return { started: false };
		}
		if (!this.disposed) {
			this._onDidReceiveLogcat.fire(`--- 开始捕获 ${serial} Logcat ---`);
		}
		this.adb.startLogcat(
			serial,
			line => {
				if (!this.disposed) {
					this._onDidReceiveLogcat.fire(line);
				}
			},
			() => {
				if (!this.disposed) {
					this._onDidReceiveLogcat.fire(`--- Logcat 已结束 (${serial}) ---`);
				}
			}
		);
		return { started: true };
	}

	override dispose(): void {
		this.disposed = true;
		for (const token of this.connectTokens.values()) {
			token.cancelled = true;
		}
		this.connectTokens.clear();
		for (const deviceId of Array.from(this.inFlightClients.keys())) {
			this.bumpDeviceGen(deviceId);
		}
		for (const deviceId of Array.from(this.inFlightUiClients.keys())) {
			this.bumpUiGen(deviceId);
		}
		this.templateBuildAbort?.abort();
		this.templateBuildAbort = undefined;
		this.gradleRunner.cancel();
		this.adb.stopLogcat();

		for (const ui of this.uiSessions.values()) {
			ui.dispose();
		}
		this.uiSessions.clear();

		for (const session of this.sessions.values()) {
			session.client.dispose();
			if (session.forwardedLocalPort && session.adbSerial) {
				void this.adb.removeForward(session.adbSerial, session.forwardedLocalPort).catch(() => undefined);
			}
		}
		this.sessions.clear();
		this.interceptEnabled.clear();
		this.pendingIntercepts.clear();
		this.deviceGen.clear();
		this.uiGen.clear();
		super.dispose();
	}
}
