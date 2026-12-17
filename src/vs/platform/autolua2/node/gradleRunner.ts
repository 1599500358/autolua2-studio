/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import * as fsSync from 'fs';
import * as path from 'path';
import { IAutoLua2BuildEvent, IAutoLua2BuildRequest } from '../common/autolua2.js';

function quoteWinCmdArg(value: string): string {
	const cleaned = value.replace(/[\r\n]/g, '').replace(/"/g, '\\"');
	if (/[\s&|<>^%=;,()!]/.test(cleaned) || cleaned.length === 0) {
		return `"${cleaned}"`;
	}
	return cleaned;
}

function findNewestApk(dir: string): string | undefined {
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

export class GradleRunner {
	private proc: ChildProcessWithoutNullStreams | undefined;
	private cancelled = false;

	public get isRunning(): boolean {
		return this.proc !== undefined && this.proc.exitCode === null && !this.proc.killed;
	}

	public start(
		repoPath: string,
		req: IAutoLua2BuildRequest,
		onEvent: (ev: IAutoLua2BuildEvent) => void
	): void {
		if (this.isRunning) {
			throw new Error('当前已有正在进行的 APK 构建任务，请等待完成或先取消。');
		}
		const isWin = process.platform === 'win32';
		const wrapperName = isWin ? 'gradlew.bat' : 'gradlew';
		const wrapperPath = path.join(repoPath, wrapperName);
		if (!fsSync.existsSync(wrapperPath)) {
			throw new Error(`未在仓库目录找到 ${wrapperName}: ${repoPath}`);
		}

		const variant = req.release ? 'Release' : 'Debug';
		const args: string[] = [
			`:app:assembleStandalone${variant}`,
			'--no-daemon',
			`-PstandaloneProject=${req.projectRoot}`,
		];
		if (req.appName?.trim()) {
			args.push(`-PstandaloneAppName=${req.appName.trim()}`);
		}
		if (req.applicationId?.trim()) {
			args.push(`-PstandaloneAppId=${req.applicationId.trim()}`);
		}
		if (req.versionName?.trim()) {
			args.push(`-PstandaloneVersionName=${req.versionName.trim()}`);
		}
		if (typeof req.versionCode === 'number' && Number.isInteger(req.versionCode) && req.versionCode >= 1) {
			args.push(`-PstandaloneVersionCode=${req.versionCode}`);
		}
		if (req.abis && req.abis.length > 0) {
			args.push(`-PstandaloneAbis=${req.abis.join(',')}`);
		}
		if (req.includeOcr !== undefined) {
			args.push(`-PstandaloneIncludeOcr=${req.includeOcr ? 'true' : 'false'}`);
		}
		if (req.launchMode) {
			args.push(`-PstandaloneLaunchMode=${req.launchMode}`);
		}
		if (req.icon !== undefined && req.icon.trim()) {
			args.push(`-PstandaloneIcon=${req.icon.trim()}`);
		}
		if (req.splash !== undefined && req.splash.trim()) {
			args.push(`-PstandaloneSplash=${req.splash.trim()}`);
		}
		if (req.floatIcon !== undefined && req.floatIcon.trim()) {
			args.push(`-PstandaloneFloatIcon=${req.floatIcon.trim()}`);
		}
		if (req.preserveConfigPaths && req.preserveConfigPaths.length > 0) {
			args.push(`-PstandalonePreservePaths=${req.preserveConfigPaths.join(',')}`);
		}
		if (req.bytecode) {
			args.push('-PstandaloneBytecode=true');
		}
		if (req.encrypt) {
			args.push('-PstandaloneEncrypt=true');
		}
		if (req.release && req.signing?.keystorePath?.trim()) {
			args.push(`-PsigningStoreFile=${req.signing.keystorePath.trim()}`);
			if (req.signing.keystorePassword !== undefined) {
				args.push(`-PsigningStorePassword=${req.signing.keystorePassword}`);
			}
			if (req.signing.keyAlias?.trim()) {
				args.push(`-PsigningKeyAlias=${req.signing.keyAlias.trim()}`);
			}
			if (req.signing.keyPassword !== undefined) {
				args.push(`-PsigningKeyPassword=${req.signing.keyPassword}`);
			}
		}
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

		const displayCmd = isWin
			? `${wrapperName} ${args.map(quoteWinCmdArg).join(' ')}`
			: `./gradlew ${args.map(a => (/[\s'"]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)).join(' ')}`;

		this.cancelled = false;
		let child: ChildProcessWithoutNullStreams;
		if (isWin) {
			const inner = `"${wrapperPath}" ${args.map(quoteWinCmdArg).join(' ')}`;
			child = spawn('cmd.exe', ['/d', '/s', '/c', `"${inner}"`], {
				cwd: repoPath,
				windowsHide: true,
				windowsVerbatimArguments: true,
			});
		} else {
			child = spawn(wrapperPath, args, {
				cwd: repoPath,
				windowsHide: true,
				shell: false,
			});
		}
		this.proc = child;
		onEvent({ type: 'start', command: displayCmd });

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
			if (this.proc === child) {
				this.proc = undefined;
			}
			onEvent({ type: 'error', message: `启动 Gradle 失败: ${err.message}` });
		});

		child.on('close', code => {
			if (outBuf.trim()) {
				onEvent({ type: 'stdout', line: outBuf });
			}
			if (errBuf.trim()) {
				onEvent({ type: 'stderr', line: errBuf });
			}
			if (this.proc === child) {
				this.proc = undefined;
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
		if (!child || child.exitCode !== null) {
			return;
		}
		this.cancelled = true;
		if (process.platform === 'win32' && child.pid) {
			try {
				spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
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
