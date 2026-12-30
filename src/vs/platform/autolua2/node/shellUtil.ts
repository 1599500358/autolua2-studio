/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import { ANDROID_APP_ID_REGEX } from '../common/autolua2.js';

/** POSIX single-quote a value for use inside an `adb shell` / `sh -c` command string. */
export function shQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Throw unless `pkg` is a syntactically valid Android application id. */
export function assertValidPackageName(pkg: string): string {
	if (typeof pkg !== 'string' || pkg.length > 255 || !ANDROID_APP_ID_REGEX.test(pkg)) {
		throw new Error(`非法的 Android 包名: ${JSON.stringify(pkg)}`);
	}
	return pkg;
}

/**
 * Sanitize a single path segment (project / directory name).
 * Strips separators and reserved characters and rejects `.` / `..` / empty names.
 */
export function sanitizePathSegment(name: string, fallback = 'project'): string {
	const cleaned = String(name ?? '')
		.replace(/[\\/:*?"<>|\0\r\n]/g, '_')
		.replace(/[$`'!]/g, '_')
		.trim();
	if (!cleaned || cleaned === '.' || cleaned === '..' || /^\.+$/.test(cleaned)) {
		return fallback;
	}
	return cleaned;
}

/** Throw unless `name` is a safe single path segment (no separators, not `.`/`..`). */
export function assertSafePathSegment(name: string): string {
	if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name)) {
		throw new Error(`非法的名称: ${JSON.stringify(name)}`);
	}
	return name;
}

/** True if `child` (after resolution) is `root` itself or located inside it. */
export function isPathInside(root: string, child: string): boolean {
	const r = path.resolve(root);
	const c = path.resolve(child);
	if (process.platform === 'win32' ? c.toLowerCase() === r.toLowerCase() : c === r) {
		return true;
	}
	const rel = path.relative(r, c);
	return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/** Resolve `relative` against `root` and throw if it escapes `root`. */
export function resolveInside(root: string, relative: string): string {
	const full = path.resolve(root, relative);
	if (!isPathInside(root, full)) {
		throw new Error(`路径越界: ${relative}`);
	}
	return full;
}
