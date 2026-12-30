/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { ZipFile } from 'yazl';
import { mergeExcludePatterns } from '../common/autolua2.js';

export interface PackagedProject {
	buffer: Buffer;
	files: string[];
	stamp: string;
}

function globToRegex(pattern: string): RegExp {
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		.replace(/\*/g, '.*')
		.replace(/\?/g, '.');
	return new RegExp(`^${escaped}$`, 'i');
}

function createMatcher(patterns: readonly string[]): (relPosix: string, baseName: string) => boolean {
	const regexes = patterns
		.map(p => p.trim().replace(/\\/g, '/').replace(/\/+$/, ''))
		.filter(p => p.length > 0 && !p.startsWith('#'))
		.map(p => ({ raw: p, hasSlash: p.includes('/'), re: globToRegex(p) }));

	return (relPosix: string, baseName: string) => {
		for (const item of regexes) {
			if (item.hasSlash) {
				if (item.re.test(relPosix) || relPosix.startsWith(`${item.raw}/`)) {
					return true;
				}
			} else if (item.re.test(baseName) || relPosix.split('/').includes(item.raw)) {
				return true;
			}
		}
		return false;
	};
}

async function loadIgnorePatterns(rootPath: string, baseExcludes?: readonly string[]): Promise<string[]> {
	const all = mergeExcludePatterns(baseExcludes);
	try {
		const content = await fs.readFile(path.join(rootPath, '.autoluaignore'), 'utf8');
		all.push(...content.split(/\r?\n/));
	} catch {
		// optional
	}
	return all;
}

export async function collectProjectFiles(rootPath: string, excludePatterns: readonly string[] = []): Promise<string[]> {
	const patterns = await loadIgnorePatterns(rootPath, excludePatterns);
	const isExcluded = createMatcher(patterns);
	const collected: string[] = [];

	async function walk(dir: string): Promise<void> {
		const entries = await fs.readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			const relPosix = path.relative(rootPath, full).replace(/\\/g, '/');
			if (isExcluded(relPosix, entry.name)) {
				continue;
			}
			if (entry.isDirectory()) {
				await walk(full);
			} else if (entry.isFile()) {
				collected.push(relPosix);
			}
		}
	}

	await walk(rootPath);
	collected.sort();
	return collected;
}

/**
 * Computes the deterministic SHA-256 stamp matching app/build.gradle.kts's prepareStandaloneProject.
 */
export async function computeProjectStamp(
	rootPath: string,
	name: string,
	version: string,
	files: readonly string[]
): Promise<string> {
	const md = crypto.createHash('sha256');
	md.update(`${name}:${version}\n`, 'utf8');
	for (const rel of files) {
		if (rel === 'standalone_build_stamp.txt' || rel === 'standalone_manifest.txt') {
			continue;
		}
		const data = await fs.readFile(path.join(rootPath, rel));
		md.update(rel, 'utf8');
		md.update(Buffer.from([0]));
		md.update(data);
		md.update(Buffer.from([0]));
	}
	return md.digest('hex');
}

/**
 * Builds a flat-root ZIP archive (package.json at ZIP root, POSIX `/` separators) using `yazl`.
 */
export async function packageProjectToZip(
	rootPath: string,
	excludePatterns: readonly string[],
	projectName = 'standalone',
	projectVersion = '1.0.0'
): Promise<PackagedProject> {
	const files = await collectProjectFiles(rootPath, excludePatterns);
	const zipfile = new ZipFile();
	for (const rel of files) {
		const data = await fs.readFile(path.join(rootPath, rel));
		zipfile.addBuffer(data, rel, { compress: true });
	}
	const buffer = await new Promise<Buffer>((resolve, reject) => {
		const chunks: Buffer[] = [];
		zipfile.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
		zipfile.outputStream.on('error', reject);
		zipfile.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
		zipfile.end();
	});
	const stamp = await computeProjectStamp(rootPath, projectName, projectVersion, files);
	return { buffer, files, stamp };
}
