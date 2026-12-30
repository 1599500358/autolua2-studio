/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import * as fsSync from 'fs';
import * as path from 'path';
import { IAutoLua2BuildEvent, IAutoLua2BuildRequest } from '../common/autolua2.js';
import { assertValidPackageName, isPathInside } from './shellUtil.js';
import { assertCmdSafeArg, buildCmdLine, getSystem32Exe } from './toolPaths.js';

/** ABIs accepted by the standalone build (mirrors app/build.gradle.kts abiFilters). */
export const SUPPORTED_ABIS: readonly string[] = ['arm64-v8a', 'armeabi-v7a', 'x86', 'x86_64'];
const LAUNCH_MODES: readonly string[] = ['showUiThenRun', 'runDirectly', 'showUiAndRun'];
/** versionName: printable, no control chars and none of the cmd.exe metacharacters. */
export const VERSION_NAME_REGEX = /^[^\x00-\x1f\x7f"%!^&|<>]{1,100}$/;
const MAX_VERSION_CODE = 2100000000;

/** Gradle project properties that carry secrets; never shown in logs / displayCmd. */
const SECRET_PROPS = new Set(['signingStorePassword', 'signingKeyPassword']);
/** Prefix Gradle maps to project properties: ORG_GRADLE_PROJECT_foo == -Pfoo for providers.gradleProperty("foo"). */
const GRADLE_ENV_PREFIX = 'ORG_GRADLE_PROJECT_';

/**
 * Newest APK in `dir`, preferring signed over `*unsigned*` outputs. Shared by the Gradle runner and
 * the backend's agent APK lookup.
 */
export function findNewestApk(dir: string): string | undefined {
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

function assertNoControlChars(value: string, label: string): string {
	if (/[\x00-\x1f\x7f]/.test(value)) {
		throw new Error(`${label} 含有控制字符/换行，已拒绝: ${JSON.stringify(value)}`);
	}
	return value;
}

/** Validates an image spec (icon/splash/floatIcon): must resolve inside `projectRoot`. Returns the trimmed spec. */
function validateProjectAsset(projectRoot: string, spec: string, label: string): string {
	const trimmed = assertNoControlChars(spec.trim(), label);
	const full = path.resolve(projectRoot, trimmed);
	if (!isPathInside(projectRoot, full)) {
		throw new Error(`${label} 必须位于项目目录内（不允许绝对路径或 ../ 越界）: ${trimmed}`);
	}
	return trimmed;
}

/** Validates a device-side relative preserve path (e.g. `res/config.json`). */
function validatePreservePath(p: string): string {
	const trimmed = assertNoControlChars(p.trim(), 'preserveConfigPaths');
	const posix = trimmed.replace(/\\/g, '/');
	if (!posix || posix.startsWith('/') || /^[a-zA-Z]:/.test(posix) || posix.split('/').includes('..') || posix.includes(',')) {
		throw new Error(`preserveConfigPaths 必须是项目内相对路径且不含逗号或 ..: ${JSON.stringify(p)}`);
	}
	return posix;
}

/**
 * Strictly validates the structured fields of a build request. Throws a descriptive Error on the
 * first invalid value. Exported for reuse/testing.
 */
export function validateStructuredBuildFields(req: Pick<IAutoLua2BuildRequest, 'applicationId' | 'versionName' | 'versionCode' | 'abis' | 'launchMode'>): void {
	if (req.applicationId?.trim()) {
		assertValidPackageName(req.applicationId.trim());
	}
	if (req.versionName?.trim() && !VERSION_NAME_REGEX.test(req.versionName.trim())) {
		throw new Error(`非法的 versionName（不允许控制字符或 " % ! ^ & | < >，最长 100）: ${JSON.stringify(req.versionName)}`);
	}
	const versionCode: unknown = req.versionCode;
	if (versionCode !== undefined && versionCode !== null) {
		if (typeof versionCode !== 'number' || !Number.isInteger(versionCode) || versionCode < 1 || versionCode > MAX_VERSION_CODE) {
			throw new Error(`非法的 versionCode（需为 1..${MAX_VERSION_CODE} 的整数）: ${JSON.stringify(versionCode)}`);
		}
	}
	if (req.abis) {
		for (const abi of req.abis) {
			if (!SUPPORTED_ABIS.includes(abi)) {
				throw new Error(`不支持的 ABI: ${JSON.stringify(abi)}（可选: ${SUPPORTED_ABIS.join(', ')}）`);
			}
		}
	}
	if (req.launchMode !== undefined && !LAUNCH_MODES.includes(req.launchMode)) {
		throw new Error(`非法的 launchMode: ${JSON.stringify(req.launchMode)}`);
	}
}

/**
 * Converts a build request into Gradle project properties. All values travel through
 * `ORG_GRADLE_PROJECT_<name>` environment variables (equivalent to `-P<name>` for
 * `providers.gradleProperty(name)` in app/build.gradle.kts), so no free-form text ever reaches the
 * `cmd.exe` command line or the process list.
 */
export function buildGradleProperties(req: IAutoLua2BuildRequest): Map<string, string> {
	validateStructuredBuildFields(req);
	const projectRoot = assertNoControlChars(req.projectRoot, 'projectRoot');
	if (!path.isAbsolute(projectRoot) || !fsSync.existsSync(projectRoot)) {
		throw new Error(`项目目录不存在或不是绝对路径: ${projectRoot}`);
	}
	const props = new Map<string, string>();
	props.set('standaloneProject', projectRoot);
	if (req.appName?.trim()) {
		props.set('standaloneAppName', assertNoControlChars(req.appName.trim(), 'appName'));
	}
	if (req.applicationId?.trim()) {
		props.set('standaloneAppId', req.applicationId.trim());
	}
	if (req.versionName?.trim()) {
		props.set('standaloneVersionName', req.versionName.trim());
	}
	if (typeof req.versionCode === 'number') {
		props.set('standaloneVersionCode', String(req.versionCode));
	}
	if (req.abis && req.abis.length > 0) {
		props.set('standaloneAbis', req.abis.join(','));
	}
	if (req.includeOcr !== undefined) {
		props.set('standaloneIncludeOcr', req.includeOcr ? 'true' : 'false');
	}
	if (req.launchMode) {
		props.set('standaloneLaunchMode', req.launchMode);
	}
	if (req.icon?.trim()) {
		props.set('standaloneIcon', validateProjectAsset(projectRoot, req.icon, 'icon'));
	}
	if (req.splash?.trim()) {
		props.set('standaloneSplash', validateProjectAsset(projectRoot, req.splash, 'splash'));
	}
	if (req.floatIcon?.trim()) {
		props.set('standaloneFloatIcon', validateProjectAsset(projectRoot, req.floatIcon, 'floatIcon'));
	}
	if (req.preserveConfigPaths && req.preserveConfigPaths.length > 0) {
		props.set('standalonePreservePaths', req.preserveConfigPaths.map(validatePreservePath).join(','));
	}
	if (req.bytecode) {
		props.set('standaloneBytecode', 'true');
	}
	if (req.encrypt) {
		props.set('standaloneEncrypt', 'true');
	}
	if (req.release && req.signing?.keystorePath?.trim()) {
		props.set('signingStoreFile', assertNoControlChars(req.signing.keystorePath.trim(), 'keystorePath'));
		if (req.signing.keystorePassword !== undefined) {
			props.set('signingStorePassword', req.signing.keystorePassword);
		}
		if (req.signing.keyAlias?.trim()) {
			props.set('signingKeyAlias', assertNoControlChars(req.signing.keyAlias.trim(), 'keyAlias'));
		}
		if (req.signing.keyPassword !== undefined) {
			props.set('signingKeyPassword', req.signing.keyPassword);
		}
	}
	return props;
}

/** Human-readable command description with secrets redacted (safe for logs, UI and clipboard). */
export function describeGradleInvocation(wrapperName: string, args: readonly string[], props: ReadonlyMap<string, string>): string {
	const shown = Array.from(props.entries())
		.map(([k, v]) => `${k}=${SECRET_PROPS.has(k) ? '******' : JSON.stringify(v)}`)
		.join(' ');
	return `${wrapperName} ${args.join(' ')}${shown ? `  [Gradle 属性经 ${GRADLE_ENV_PREFIX}* 环境变量传递: ${shown}]` : ''}`;
}

/** Child environment: inherited env minus any stale standalone/signing properties, plus ours. */
function buildChildEnv(props: ReadonlyMap<string, string>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(process.env)) {
		const upper = k.toUpperCase();
		if (upper.startsWith(`${GRADLE_ENV_PREFIX}STANDALONE`) || upper.startsWith(`${GRADLE_ENV_PREFIX}SIGNING`)) {
			continue;
		}
		env[k] = v;
	}
	for (const [k, v] of props) {
		env[`${GRADLE_ENV_PREFIX}${k}`] = v;
	}
	return env;
}

export class GradleRunner {
	private proc: ChildProcessWithoutNullStreams | undefined;
	/** True from spawn until the child's 'close' (or a spawn 'error'); not cleared by kill(). */
	private running = false;
	private cancelled = false;

	public get isRunning(): boolean {
		return this.running;
	}

	public start(
		repoPath: string,
		req: IAutoLua2BuildRequest,
		onEvent: (ev: IAutoLua2BuildEvent) => void
	): void {
		if (this.running) {
			throw new Error('当前已有正在进行的 APK 构建任务，请等待完成或先取消。');
		}
		const isWin = process.platform === 'win32';
		const wrapperName = isWin ? 'gradlew.bat' : 'gradlew';
		const wrapperPath = path.join(repoPath, wrapperName);
		if (!fsSync.existsSync(wrapperPath)) {
			throw new Error(`未在仓库目录找到 ${wrapperName}: ${repoPath}`);
		}

		const props = buildGradleProperties(req);

		// Only constant, metacharacter-free tokens go on the command line.
		const variant = req.release ? 'Release' : 'Debug';
		const args: string[] = [
			`:app:assembleStandalone${variant}`,
			'--no-daemon',
		];
		if (req.offline) {
			args.push('--offline');
			if (req.release) {
				// Avoid offline failures when lint-gradle is absent from the local Gradle cache.
				args.push(
					'-x', ':engine:extractStandaloneReleaseAnnotations',
					'-x', ':engine:lintVitalAnalyzeStandaloneRelease',
					'-x', ':app:lintVitalAnalyzeStandaloneRelease',
					'-x', ':app:lintVitalReportStandaloneRelease',
					'-x', ':app:lintVitalStandaloneRelease'
				);
			}
		}

		const displayCmd = describeGradleInvocation(isWin ? wrapperName : './gradlew', args, props);
		const env = buildChildEnv(props);

		let child: ChildProcessWithoutNullStreams;
		if (isWin) {
			// .bat files can only be run through cmd.exe. buildCmdLine() rejects any token containing
			// " % ! ^ & | < > or newlines, so nothing on this line can be interpreted by cmd.
			assertCmdSafeArg(repoPath, 'Gradle 仓库路径');
			const cmdLine = buildCmdLine(wrapperPath, args);
			child = spawn(getSystem32Exe('cmd.exe'), ['/d', '/s', '/c', cmdLine], {
				cwd: repoPath,
				env,
				windowsHide: true,
				windowsVerbatimArguments: true,
			});
		} else {
			child = spawn(wrapperPath, args, {
				cwd: repoPath,
				env,
				windowsHide: true,
				shell: false,
			});
		}
		this.cancelled = false;
		this.proc = child;
		this.running = true;
		onEvent({ type: 'start', command: displayCmd });

		let settled = false;
		const finish = () => {
			if (this.proc === child) {
				this.proc = undefined;
				this.running = false;
			}
		};

		let outBuf = '';
		let errBuf = '';
		const flushLines = (stream: 'stdout' | 'stderr', chunk: string) => {
			if (stream === 'stdout') {
				outBuf += chunk;
				const parts = outBuf.split(/\r?\n/);
				outBuf = parts.pop() ?? '';
				for (const line of parts) {
					onEvent({ type: 'stdout', line });
				}
			} else {
				errBuf += chunk;
				const parts = errBuf.split(/\r?\n/);
				errBuf = parts.pop() ?? '';
				for (const line of parts) {
					onEvent({ type: 'stderr', line });
				}
			}
		};

		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => flushLines('stdout', chunk));
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => flushLines('stderr', chunk));

		child.on('error', err => {
			if (child.pid !== undefined) {
				// Process is (or was) running, e.g. a failed kill(); wait for 'close' to settle.
				onEvent({ type: 'stderr', line: `[Gradle 进程错误] ${err.message}` });
				return;
			}
			if (settled) {
				return;
			}
			settled = true;
			finish();
			onEvent({ type: 'error', message: `启动 Gradle 失败: ${err.message}` });
		});

		child.on('close', code => {
			finish();
			if (settled) {
				return;
			}
			settled = true;
			if (outBuf.trim()) {
				onEvent({ type: 'stdout', line: outBuf });
			}
			if (errBuf.trim()) {
				onEvent({ type: 'stderr', line: errBuf });
			}
			const exitCode = typeof code === 'number' ? code : (this.cancelled ? -1 : 1);
			let apkPath: string | undefined;
			if (exitCode === 0 && !this.cancelled) {
				const outDir = path.join(repoPath, 'app', 'build', 'outputs', 'apk', 'standalone', req.release ? 'release' : 'debug');
				apkPath = findNewestApk(outDir);
			}
			onEvent({
				type: 'done',
				exitCode,
				apkPath,
				message: this.cancelled
					? '构建已取消。'
					: exitCode === 0
						? (apkPath ? `构建成功: ${apkPath}` : '构建成功，但未在输出目录找到 APK。')
						: `构建失败 (退出码 ${exitCode})。`,
			});
		});
	}

	public cancel(): void {
		const child = this.proc;
		if (!child || !this.running) {
			return;
		}
		this.cancelled = true;
		if (process.platform === 'win32' && child.pid) {
			try {
				const killer = spawn(getSystem32Exe('taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
				killer.on('error', () => {
					try {
						child.kill('SIGTERM');
					} catch {
						// ignore
					}
				});
			} catch {
				// fallback below
			}
		}
		try {
			child.kill('SIGTERM');
		} catch {
			// ignore
		}
	}
}
