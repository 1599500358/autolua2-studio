/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Helpers for locating trusted external tools (bundled resources, Android SDK, Java) and for
// building `cmd.exe` command lines that are provably free of cmd metacharacters.

import * as fsSync from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

/**
 * Characters that `cmd.exe` interprets even inside double quotes (`"` / `%` / `!` with delayed
 * expansion) or outside of them (`^ & | < >`), plus line breaks and NUL. Any argument that must be
 * placed on a `cmd.exe /c` command line is rejected if it contains one of these.
 */
const CMD_UNSAFE_CHARS = /["%!^&|<>\r\n\0]/;

/** True if `value` can be placed (double-quoted) on a `cmd.exe /c` command line without interpretation. */
export function isCmdSafeArg(value: string): boolean {
	return typeof value === 'string' && !CMD_UNSAFE_CHARS.test(value);
}

/** Throw unless `value` is safe for a `cmd.exe /c` command line (see {@link isCmdSafeArg}). */
export function assertCmdSafeArg(value: string, label: string): string {
	if (!isCmdSafeArg(value)) {
		throw new Error(`${label} 含有 cmd.exe 无法安全传递的字符 (" % ! ^ & | < > 或换行)，已拒绝执行: ${JSON.stringify(value)}`);
	}
	return value;
}

/**
 * Builds the verbatim argument string for `spawn('cmd.exe', ['/d', '/s', '/c', <result>], { windowsVerbatimArguments: true })`.
 * Every token (including the executable) is validated with {@link assertCmdSafeArg} and wrapped in double quotes,
 * so the only remaining special character (space) is neutralised.
 */
export function buildCmdLine(exe: string, args: readonly string[]): string {
	assertCmdSafeArg(exe, '可执行文件路径');
	const quoted = args.map((a, i) => `"${assertCmdSafeArg(a, `第 ${i + 1} 个命令行参数`)}"`);
	return `""${exe}" ${quoted.join(' ')}"`;
}

/**
 * Directories that ship with the AutoLua2 Studio installation (`resources/autolua2`).
 * Deliberately does NOT include anything derived from `process.cwd()`: the working directory may be
 * an untrusted project folder.
 */
export function getBundledResourceDirs(): string[] {
	const dirs = new Set<string>();
	try {
		const here = path.dirname(fileURLToPath(import.meta.url));
		dirs.add(path.resolve(here, '..', '..', '..', '..', '..', 'resources', 'autolua2'));
		dirs.add(path.resolve(here, '..', '..', '..', '..', '..', '..', 'resources', 'autolua2'));
	} catch {
		// Not running from a file URL.
	}
	const exeDir = path.dirname(process.execPath);
	dirs.add(path.join(exeDir, 'resources', 'autolua2'));
	dirs.add(path.join(exeDir, 'resources', 'app', 'resources', 'autolua2'));
	return Array.from(dirs).filter(d => {
		try {
			return fsSync.statSync(d).isDirectory();
		} catch {
			return false;
		}
	});
}

/**
 * Absolute path of a Windows system executable (e.g. `cmd.exe`, `taskkill.exe`). Using an absolute path
 * avoids libuv's implicit current-directory lookup for bare executable names on Windows.
 */
export function getSystem32Exe(name: string): string {
	const systemRoot = process.env['SystemRoot'] || process.env['windir'] || 'C:\\Windows';
	return path.join(systemRoot, 'System32', name);
}

/** Look up `names` on PATH, skipping relative / empty PATH segments (which would resolve against cwd). */
export function findOnPath(names: readonly string[]): string | undefined {
	const envPath = process.env['PATH'] || process.env['Path'] || '';
	for (const seg of envPath.split(path.delimiter)) {
		const dir = seg.trim().replace(/^"(.*)"$/, '$1');
		if (!dir || !path.isAbsolute(dir)) {
			continue;
		}
		for (const n of names) {
			const full = path.join(dir, n);
			try {
				if (fsSync.statSync(full).isFile()) {
					return full;
				}
			} catch {
				// keep looking
			}
		}
	}
	return undefined;
}

/** Android SDK roots in priority order: ANDROID_HOME, ANDROID_SDK_ROOT, then the default per-user install location. */
export function getAndroidSdkRoots(): string[] {
	const roots: string[] = [];
	const add = (p: string | undefined) => {
		if (p && p.trim() && path.isAbsolute(p.trim()) && !roots.includes(p.trim())) {
			roots.push(p.trim());
		}
	};
	add(process.env['ANDROID_HOME']);
	add(process.env['ANDROID_SDK_ROOT']);
	if (process.platform === 'win32') {
		add(process.env['LOCALAPPDATA'] ? path.join(process.env['LOCALAPPDATA'], 'Android', 'Sdk') : undefined);
	} else {
		add(path.join(os.homedir(), 'Library', 'Android', 'sdk'));
		add(path.join(os.homedir(), 'Android', 'Sdk'));
	}
	return roots;
}

/** Compare dotted numeric versions (e.g. build-tools `35.0.0` vs `9.0.0`), descending-friendly. */
export function compareVersionStrings(a: string, b: string): number {
	const pa = a.split(/[.\-]/);
	const pb = b.split(/[.\-]/);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const na = Number.parseInt(pa[i] ?? '0', 10);
		const nb = Number.parseInt(pb[i] ?? '0', 10);
		const va = Number.isNaN(na) ? 0 : na;
		const vb = Number.isNaN(nb) ? 0 : nb;
		if (va !== vb) {
			return va - vb;
		}
	}
	return a.localeCompare(b);
}

/** Locate a `java` executable via JAVA_HOME, then PATH. */
export function findJavaExecutable(): string | undefined {
	const exe = process.platform === 'win32' ? 'java.exe' : 'java';
	const javaHome = process.env['JAVA_HOME']?.trim();
	if (javaHome && path.isAbsolute(javaHome)) {
		const cand = path.join(javaHome, 'bin', exe);
		try {
			if (fsSync.statSync(cand).isFile()) {
				return cand;
			}
		} catch {
			// fall through
		}
	}
	return findOnPath([exe]);
}
