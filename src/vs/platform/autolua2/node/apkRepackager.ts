/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as fsSync from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as yauzl from 'yauzl';
import { IAutoLua2BuildRequest, mergeExcludePatterns, resolveProjectPackageId } from '../common/autolua2.js';
import { AutoLuaPackageJson } from '../common/autolua2TypesModel.js';
import { ApkSigningOptions, ZipEntryInput, buildAndSignApk } from './apkSigner.js';
import { patchAndroidManifestAxml, readAxmlMinSdkVersion } from './axmlPatcher.js';
import { validateStructuredBuildFields } from './gradleRunner.js';
import { compileLuaToBytecode, findLuacBinary, isObfuscatedLua, obfuscateLuaScript } from './luaCrypto.js';
import { assertValidPackageName, isPathInside, resolveInside } from './shellUtil.js';
import { getBundledResourceDirs } from './toolPaths.js';
import { collectProjectFiles } from './zip.js';

export interface StandaloneTemplateMeta {
	readonly id: string;
	readonly file: string;
	readonly abi: string;
	readonly abis: readonly string[];
	readonly includeOcr: boolean;
	readonly variant: 'debug' | 'release';
	readonly placeholderPackage: string;
	readonly placeholderAppName: string;
	readonly placeholderProjectName: string;
	readonly launcherIconEntry: string;
	readonly bytes: number;
	readonly sha256?: string;
	readonly builtAt?: string;
}

export interface ResolvedTemplate extends StandaloneTemplateMeta {
	readonly fullPath: string;
	readonly resourcesDir: string;
}

export interface BundledAgentMeta {
	readonly file: string;
	readonly fullPath: string;
	readonly packageName: string;
	readonly versionName: string;
	readonly versionCode: number;
	readonly variant?: string;
	readonly abis?: readonly string[];
	readonly bytes?: number;
	readonly sha256?: string;
}

export interface RepackageOptions {
	readonly signal?: AbortSignal;
	/**
	 * Exact filesystem paths explicitly chosen by the user via a file-open dialog (for brand
	 * `icon` / `splash` / `floatIcon` outside `projectRoot`). Any path outside `projectRoot` that
	 * is not in this set is rejected.
	 */
	readonly allowedAssetPaths?: ReadonlySet<string>;
}

/** Raised when a bundled template APK or Agent APK fails SHA-256 or byte-length verification. */
export class IntegrityError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'IntegrityError';
	}
}

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;
const HASH_CHUNK_BYTES = 1024 * 1024;

function normalizePathForCompare(p: string): string {
	const resolved = path.resolve(p);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw new Error('构建已取消。');
	}
}

/** Streams `filePath` synchronously in 1 MiB chunks to compute its SHA-256 hex digest and size. */
export function computeFileSha256Sync(filePath: string): { sha256: string; bytes: number } {
	const hash = crypto.createHash('sha256');
	const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
	const fd = fsSync.openSync(filePath, 'r');
	let bytes = 0;
	try {
		for (; ;) {
			const n = fsSync.readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) {
				break;
			}
			hash.update(n === buf.length ? buf : buf.subarray(0, n));
			bytes += n;
		}
	} finally {
		fsSync.closeSync(fd);
	}
	return { sha256: hash.digest('hex'), bytes };
}

/** Streams `filePath` asynchronously to compute its SHA-256 hex digest and size. */
export async function computeFileSha256(filePath: string): Promise<{ sha256: string; bytes: number }> {
	return new Promise((resolve, reject) => {
		const hash = crypto.createHash('sha256');
		let bytes = 0;
		const stream = fsSync.createReadStream(filePath, { highWaterMark: HASH_CHUNK_BYTES });
		stream.on('data', (chunk: Buffer | string) => {
			const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
			bytes += b.length;
			hash.update(b);
		});
		stream.on('error', reject);
		stream.on('end', () => resolve({ sha256: hash.digest('hex'), bytes }));
	});
}

function assertIntegrityMatches(
	actual: { sha256: string; bytes: number },
	expectedSha256: string | undefined,
	expectedBytes: number | undefined,
	label: string,
	filePath: string
): string {
	const expectedHex = expectedSha256?.trim().toLowerCase();
	if (!expectedHex || !SHA256_HEX_REGEX.test(expectedHex)) {
		throw new IntegrityError(`${label} 缺少有效的 sha256 校验值，已拒绝使用: ${filePath}`);
	}
	if (typeof expectedBytes === 'number' && Number.isFinite(expectedBytes) && actual.bytes !== expectedBytes) {
		throw new IntegrityError(
			`${label} 文件大小校验失败（期望 ${expectedBytes} 字节，实际 ${actual.bytes} 字节），文件可能已损坏或被篡改: ${filePath}`
		);
	}
	if (actual.sha256 !== expectedHex) {
		throw new IntegrityError(
			`${label} SHA-256 校验失败（期望 ${expectedHex}，实际 ${actual.sha256}），文件可能已损坏或被篡改: ${filePath}`
		);
	}
	return actual.sha256;
}

/** Verifies byte length (when given) and SHA-256 of `filePath` synchronously; throws {@link IntegrityError} on mismatch. */
export function verifyFileIntegritySync(
	filePath: string,
	expectedSha256: string | undefined,
	expectedBytes: number | undefined,
	label: string
): string {
	const expectedHex = expectedSha256?.trim().toLowerCase();
	if (!expectedHex || !SHA256_HEX_REGEX.test(expectedHex)) {
		throw new IntegrityError(`${label} 缺少有效的 sha256 校验值，已拒绝使用: ${filePath}`);
	}
	if (typeof expectedBytes === 'number' && Number.isFinite(expectedBytes)) {
		const st = fsSync.statSync(filePath);
		if (st.size !== expectedBytes) {
			throw new IntegrityError(
				`${label} 文件大小校验失败（期望 ${expectedBytes} 字节，实际 ${st.size} 字节），文件可能已损坏或被篡改: ${filePath}`
			);
		}
	}
	const actual = computeFileSha256Sync(filePath);
	return assertIntegrityMatches(actual, expectedHex, expectedBytes, label, filePath);
}

/** Verifies byte length (when given) and SHA-256 of `filePath` asynchronously; throws {@link IntegrityError} on mismatch. */
export async function verifyFileIntegrity(
	filePath: string,
	expectedSha256: string | undefined,
	expectedBytes: number | undefined,
	label: string
): Promise<string> {
	const expectedHex = expectedSha256?.trim().toLowerCase();
	if (!expectedHex || !SHA256_HEX_REGEX.test(expectedHex)) {
		throw new IntegrityError(`${label} 缺少有效的 sha256 校验值，已拒绝使用: ${filePath}`);
	}
	if (typeof expectedBytes === 'number' && Number.isFinite(expectedBytes)) {
		const st = await fs.stat(filePath);
		if (st.size !== expectedBytes) {
			throw new IntegrityError(
				`${label} 文件大小校验失败（期望 ${expectedBytes} 字节，实际 ${st.size} 字节），文件可能已损坏或被篡改: ${filePath}`
			);
		}
	}
	const actual = await computeFileSha256(filePath);
	return assertIntegrityMatches(actual, expectedHex, expectedBytes, label, filePath);
}

function getTemplateSearchDirs(engineRepoPath?: string): Array<{ tplDir: string; resourcesDir: string }> {
	const out: Array<{ tplDir: string; resourcesDir: string }> = [];
	const seen = new Set<string>();
	const addDir = (tplDir: string, resourcesDir: string) => {
		const norm = normalizePathForCompare(tplDir);
		if (seen.has(norm)) {
			return;
		}
		try {
			if (fsSync.statSync(tplDir).isDirectory()) {
				seen.add(norm);
				out.push({ tplDir, resourcesDir });
			}
		} catch {
			// ignore missing dirs
		}
	};

	for (const resDir of getBundledResourceDirs()) {
		addDir(path.join(resDir, 'templates'), resDir);
	}
	const explicitRepo = engineRepoPath?.trim();
	if (explicitRepo && path.isAbsolute(explicitRepo)) {
		const repoTplDir = path.join(explicitRepo, 'app', 'build', 'outputs', 'templates');
		addDir(repoTplDir, repoTplDir);
	}
	return out;
}

/**
 * Lists standalone template APKs from bundled `resources/autolua2/templates/manifest.json` (and an
 * explicitly configured absolute `engineRepoPath`, if provided). Every existing template APK is
 * verified against its manifest `sha256` and `bytes` before being returned; throws
 * {@link IntegrityError} if any template fails verification.
 */
export function listAvailableTemplates(engineRepoPath?: string): ResolvedTemplate[] {
	const results: ResolvedTemplate[] = [];
	const seen = new Set<string>();
	for (const { tplDir, resourcesDir } of getTemplateSearchDirs(engineRepoPath)) {
		const manifestPath = path.join(tplDir, 'manifest.json');
		if (!fsSync.existsSync(manifestPath)) {
			continue;
		}
		let parsed: { templates?: StandaloneTemplateMeta[] };
		try {
			const raw = fsSync.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
			parsed = JSON.parse(raw) as { templates?: StandaloneTemplateMeta[] };
		} catch {
			// ignore malformed manifest
			continue;
		}
		if (!Array.isArray(parsed.templates)) {
			continue;
		}
		for (const item of parsed.templates) {
			if (!item || typeof item.file !== 'string' || !item.file.trim()) {
				continue;
			}
			let fullPath: string;
			try {
				fullPath = resolveInside(tplDir, item.file);
			} catch {
				throw new IntegrityError(`模板 manifest.json 中包含越界文件路径: ${JSON.stringify(item.file)}`);
			}
			if (!fsSync.existsSync(fullPath)) {
				continue;
			}
			verifyFileIntegritySync(
				fullPath,
				item.sha256,
				typeof item.bytes === 'number' ? item.bytes : undefined,
				`模板 APK (${item.id || item.file})`
			);
			const key = `${item.variant}|${[...(item.abis || [item.abi])].sort().join(',')}|${Boolean(item.includeOcr)}`;
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			results.push({ ...item, fullPath, resourcesDir });
		}
	}
	return results;
}

/**
 * Resolves the bundled Agent APK from trusted installation directories (`resources/autolua2/agent-meta.json`)
 * and verifies its `sha256` and `bytes` before returning. Throws {@link IntegrityError} on mismatch or
 * missing `sha256`. Never searches `process.cwd()`.
 */
export function resolveBundledAgent(_engineRepoPath?: string): BundledAgentMeta | undefined {
	for (const resDir of getBundledResourceDirs()) {
		const metaPath = path.join(resDir, 'agent-meta.json');
		if (!fsSync.existsSync(metaPath)) {
			continue;
		}
		let parsed: Partial<BundledAgentMeta>;
		try {
			const raw = fsSync.readFileSync(metaPath, 'utf8').replace(/^\uFEFF/, '');
			parsed = JSON.parse(raw) as Partial<BundledAgentMeta>;
		} catch {
			continue;
		}
		if (!parsed.file || typeof parsed.file !== 'string') {
			continue;
		}
		let fullPath: string;
		try {
			fullPath = resolveInside(resDir, parsed.file);
		} catch {
			throw new IntegrityError(`agent-meta.json 中包含越界文件路径: ${JSON.stringify(parsed.file)}`);
		}
		if (!fsSync.existsSync(fullPath)) {
			continue;
		}
		const verifiedSha256 = verifyFileIntegritySync(
			fullPath,
			parsed.sha256,
			typeof parsed.bytes === 'number' ? parsed.bytes : undefined,
			`内置 Agent APK (${parsed.file})`
		);
		return {
			file: parsed.file,
			fullPath,
			packageName: parsed.packageName || 'com.autolua.autolua2',
			versionName: parsed.versionName || '0.0.0',
			versionCode: typeof parsed.versionCode === 'number' ? parsed.versionCode : 1,
			variant: parsed.variant,
			abis: parsed.abis,
			bytes: parsed.bytes,
			sha256: verifiedSha256,
		};
	}
	return undefined;
}

export function findMatchingTemplate(
	opts: { release: boolean; abis?: readonly string[]; includeOcr?: boolean },
	engineRepoPath?: string
): ResolvedTemplate | undefined {
	const variant: 'debug' | 'release' = opts.release ? 'release' : 'debug';
	const includeOcr = Boolean(opts.includeOcr);
	const reqAbis = (opts.abis && opts.abis.length > 0 ? opts.abis : ['arm64-v8a']).map(a => a.trim()).filter(Boolean).sort();
	const templates = listAvailableTemplates(engineRepoPath);

	return templates.find(t => {
		if (t.variant !== variant || Boolean(t.includeOcr) !== includeOcr) {
			return false;
		}
		const tAbis = [...(t.abis && t.abis.length > 0 ? t.abis : [t.abi])].sort();
		return tAbis.length === reqAbis.length && tAbis.every((a, i) => a === reqAbis[i]);
	});
}

function isOldSignatureEntry(name: string): boolean {
	if (name === 'stamp-cert-sha256') { return true; }
	if (!name.startsWith('META-INF/')) { return false; }
	const upper = name.toUpperCase();
	if (upper.startsWith('META-INF/COM/ANDROID/BUILD/')) { return false; }
	return upper === 'META-INF/MANIFEST.MF' ||
		upper.endsWith('.SF') ||
		upper.endsWith('.RSA') ||
		upper.endsWith('.DSA') ||
		upper.endsWith('.EC') ||
		upper.endsWith('.MF');
}

function readZipEntryRaw(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const cb = (err: Error | null, stream?: NodeJS.ReadableStream) => {
			if (err || !stream) {
				reject(err ?? new Error(`无法读取 ZIP 条目: ${entry.fileName}`));
				return;
			}
			const chunks: Buffer[] = [];
			stream.on('data', (c: Buffer) => chunks.push(c));
			stream.on('error', reject);
			stream.on('end', () => resolve(Buffer.concat(chunks)));
		};
		if (entry.compressionMethod !== 0) {
			const rawOpts: yauzl.ZipFileOptions = { decompress: false, decrypt: null, start: null, end: null };
			zip.openReadStream(entry, rawOpts, cb);
		} else {
			zip.openReadStream(entry, cb);
		}
	});
}

function readZipEntryDecompressed(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		zip.openReadStream(entry, (err, stream) => {
			if (err || !stream) {
				reject(err ?? new Error(`无法解压 ZIP 条目: ${entry.fileName}`));
				return;
			}
			const chunks: Buffer[] = [];
			stream.on('data', (c: Buffer) => chunks.push(c));
			stream.on('error', reject);
			stream.on('end', () => resolve(Buffer.concat(chunks)));
		});
	});
}

function sanitizeFileName(raw: string): string {
	return raw.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '') || 'standalone';
}

/** Validates PNG / JPEG / WebP magic bytes and returns the canonical file extension, or `undefined`. */
export function detectImageFormat(data: Buffer): 'png' | 'jpg' | 'webp' | undefined {
	if (
		data.length >= 8 &&
		data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
		data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
	) {
		return 'png';
	}
	if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
		return 'jpg';
	}
	if (
		data.length >= 12 &&
		data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 &&
		data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50
	) {
		return 'webp';
	}
	return undefined;
}

export interface ResolvedBrandAsset {
	readonly ext: 'png' | 'jpg' | 'webp';
	readonly data: Buffer;
	readonly isExternal: boolean;
	readonly fullPath: string;
}

/**
 * Resolves and validates a brand image asset (`icon`, `splash`, `floatIcon`).
 *
 * Security checks:
 * 1. Rejects control characters and any path resolving outside `projectRoot`, unless the exact
 *    resolved path appears in `allowedAssetPaths` (files explicitly picked via a file dialog).
 * 2. Follows symlinks via `realpath` and rejects project-local symlinks that point outside `projectRoot`.
 * 3. Validates PNG / JPEG / WebP magic bytes before returning the buffer.
 */
export async function resolveBrandAsset(
	projectRoot: string,
	spec: string | undefined,
	label: string,
	allowedAssetPaths?: ReadonlySet<string>,
	onLog?: (line: string) => void
): Promise<ResolvedBrandAsset | undefined> {
	const trimmed = spec?.trim();
	if (!trimmed) {
		return undefined;
	}
	if (/[\x00-\x1f\x7f]/.test(trimmed)) {
		throw new Error(`${label} 路径含有控制字符，已拒绝: ${JSON.stringify(trimmed)}`);
	}
	const full = path.resolve(projectRoot, trimmed);
	const insideProject = isPathInside(projectRoot, full);
	let explicitlyAllowed = false;
	if (!insideProject && allowedAssetPaths && allowedAssetPaths.size > 0) {
		const targetNorm = normalizePathForCompare(full);
		for (const allowed of allowedAssetPaths) {
			if (normalizePathForCompare(allowed) === targetNorm) {
				explicitlyAllowed = true;
				break;
			}
		}
	}
	if (!insideProject && !explicitlyAllowed) {
		throw new Error(`${label} 必须位于项目目录内（不允许绝对路径或 ../ 越界）: ${trimmed}`);
	}

	let realFull: string;
	try {
		realFull = await fs.realpath(full);
	} catch (err) {
		const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined;
		if (code === 'ENOENT') {
			onLog?.(`[Template] 警告：未找到 ${label} 文件，已跳过: ${trimmed}`);
			return undefined;
		}
		throw err;
	}

	if (insideProject) {
		const realRoot = await fs.realpath(projectRoot);
		if (!isPathInside(realRoot, realFull)) {
			throw new Error(`${label} 指向项目目录之外的符号链接，已拒绝: ${trimmed}`);
		}
	}

	const data = await fs.readFile(realFull);
	const ext = detectImageFormat(data);
	if (!ext) {
		throw new Error(`${label} 不是有效的 PNG / JPEG / WebP 图片文件（文件头校验失败）: ${trimmed}`);
	}
	return { ext, data, isExternal: !insideProject, fullPath: full };
}

export interface RepackageResult {
	readonly apkPath: string;
	readonly bytes: number;
	readonly elapsedMs: number;
	readonly templateId: string;
	readonly signerMode: 'apksigner' | 'builtin-pem' | 'builtin-debug';
	readonly fileCount: number;
	readonly bytecodeCount: number;
	/** Number of Lua scripts wrapped in the AL2E obfuscation envelope. */
	readonly encryptedCount: number;
}

export async function repackageStandaloneApk(
	req: IAutoLua2BuildRequest,
	excludePatterns: readonly string[],
	onLog: (line: string) => void,
	signing?: ApkSigningOptions,
	options?: RepackageOptions
): Promise<RepackageResult> {
	const signal = options?.signal;
	throwIfAborted(signal);
	validateStructuredBuildFields(req);

	const startedAt = Date.now();
	const template = findMatchingTemplate({
		release: req.release,
		abis: req.abis,
		includeOcr: req.includeOcr,
	}, req.engineRepoPath);
	if (!template) {
		const abisDesc = (req.abis && req.abis.length > 0 ? req.abis : ['arm64-v8a']).join(',');
		throw new Error(
			`未找到匹配的模板 APK (variant=${req.release ? 'release' : 'debug'}, abi=${abisDesc}, ocr=${Boolean(req.includeOcr)})。请切换为「Gradle 源码构建」或运行 node build_templates.mjs 生成对应模板。`
		);
	}

	const verifiedSha = await verifyFileIntegrity(
		template.fullPath,
		template.sha256,
		typeof template.bytes === 'number' ? template.bytes : undefined,
		`模板 APK (${template.id})`
	);
	throwIfAborted(signal);

	onLog(`[Template] 使用模板: ${template.id} (${path.basename(template.fullPath)}, ${(template.bytes / 1024 / 1024).toFixed(2)} MB, sha256=${verifiedSha.slice(0, 12)}...)`);

	const pkgPath = path.join(req.projectRoot, 'package.json');
	const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as AutoLuaPackageJson;
	const projectName = (pkg.name || 'standalone').trim() || 'standalone';
	const appName = (req.appName?.trim() || pkg.android?.appName?.trim() || projectName);
	const applicationId = assertValidPackageName(req.applicationId?.trim() || resolveProjectPackageId(pkg));
	const versionName = (req.versionName?.trim() || pkg.version?.trim() || '1.0.0');
	const versionCode = Math.max(1, Math.trunc(req.versionCode ?? pkg.android?.versionCode ?? 1));
	const launchMode = req.launchMode ?? pkg.android?.launchMode ?? 'showUiThenRun';
	const preserveConfigPaths = (req.preserveConfigPaths && req.preserveConfigPaths.length > 0)
		? [...req.preserveConfigPaths]
		: (pkg.android?.preserveConfigPaths && pkg.android.preserveConfigPaths.length > 0
			? [...pkg.android.preserveConfigPaths]
			: ['res/config.json']);

	const wantBytecode = Boolean(req.bytecode ?? pkg.build?.bytecode);
	const wantObfuscate = Boolean(req.encrypt ?? pkg.build?.encrypt);
	const luacBin = wantBytecode ? findLuacBinary() : undefined;
	if (wantBytecode && !luacBin) {
		onLog('[Template] 警告：已勾选字节码编译，但未找到内置 luac 5.4 可执行文件（应位于安装目录 resources/autolua2/luac.exe），将跳过字节码编译。');
	}

	// Build updated bundled package.json copy (without mutating disk file).
	const bundledPkg: AutoLuaPackageJson = {
		...pkg,
		name: projectName,
		version: versionName,
		android: {
			...(pkg.android ?? {}),
			appName,
			applicationId,
			versionCode,
			launchMode,
			includeOcr: Boolean(template.includeOcr),
			abis: [...template.abis],
			preserveConfigPaths,
		},
		float: {
			...(pkg.float ?? {}),
		},
		build: {
			...(pkg.build ?? {}),
			bytecode: Boolean(wantBytecode && luacBin),
			encrypt: wantObfuscate,
		},
	};

	const effectiveExcludes = mergeExcludePatterns(excludePatterns);
	const projectFiles = (await collectProjectFiles(req.projectRoot, effectiveExcludes))
		.filter(rel => rel !== 'standalone_build_stamp.txt' && rel !== 'standalone_manifest.txt');
	const fileDataMap = new Map<string, Buffer>();

	let bytecodeCount = 0;
	let obfuscatedCount = 0;

	for (const rel of projectFiles) {
		throwIfAborted(signal);
		if (rel === 'package.json') {
			continue; // inserted below after brand asset checks
		}
		let data: Buffer = await fs.readFile(path.join(req.projectRoot, rel));
		const isEngineLua = rel.startsWith('src/') && rel.toLowerCase().endsWith('.lua');
		if (isEngineLua && (wantBytecode || wantObfuscate) && !isObfuscatedLua(data)) {
			let isBc = false;
			if (wantBytecode && luacBin) {
				data = await compileLuaToBytecode(luacBin, data, rel, { signal });
				isBc = true;
				bytecodeCount++;
			}
			if (wantObfuscate) {
				data = obfuscateLuaScript(data, rel, isBc);
				obfuscatedCount++;
			}
		}
		fileDataMap.set(rel, data);
	}

	throwIfAborted(signal);

	// Resolve & validate brand assets (must reside inside projectRoot unless explicitly dialog-selected; magic bytes checked).
	const iconAsset = await resolveBrandAsset(req.projectRoot, req.icon ?? pkg.android?.icon, 'icon', options?.allowedAssetPaths, onLog);
	const splashAsset = await resolveBrandAsset(req.projectRoot, req.splash ?? pkg.android?.splash, 'splash', options?.allowedAssetPaths, onLog);
	const floatIconAsset = await resolveBrandAsset(req.projectRoot, req.floatIcon ?? pkg.float?.icon, 'floatIcon', options?.allowedAssetPaths, onLog);

	if (splashAsset?.isExternal) {
		const rel = `res/brand/_splash.${splashAsset.ext}`;
		fileDataMap.set(rel, splashAsset.data);
		bundledPkg.android!.splash = rel;
	} else if (splashAsset) {
		bundledPkg.android!.splash = path.relative(req.projectRoot, splashAsset.fullPath).replace(/\\/g, '/');
	}
	if (floatIconAsset?.isExternal) {
		const rel = `res/brand/_float.${floatIconAsset.ext}`;
		fileDataMap.set(rel, floatIconAsset.data);
		bundledPkg.float!.icon = rel;
	} else if (floatIconAsset) {
		bundledPkg.float!.icon = path.relative(req.projectRoot, floatIconAsset.fullPath).replace(/\\/g, '/');
	}

	fileDataMap.set('package.json', Buffer.from(`${JSON.stringify(bundledPkg, null, 2)}\n`, 'utf8'));

	const sortedRelPaths = Array.from(fileDataMap.keys()).sort();
	const manifestBuf = Buffer.from(sortedRelPaths.join('\n'), 'utf8');
	const md = crypto.createHash('sha256');
	md.update(`${projectName}:${versionName}\n`, 'utf8');
	for (const rel of sortedRelPaths) {
		md.update(rel, 'utf8');
		md.update(Buffer.from([0]));
		md.update(fileDataMap.get(rel)!);
		md.update(Buffer.from([0]));
	}
	const stampHex = md.digest('hex');
	onLog(`[Template] 已收集 ${sortedRelPaths.length} 个项目文件 (bytecode=${bytecodeCount}, obfuscated=${obfuscatedCount}, stamp=${stampHex.slice(0, 12)})`);

	// Read template APK via yauzl, streaming unchanged entries without re-compression.
	const outEntries: ZipEntryInput[] = [];
	let iconReplaced = false;
	let manifestMinSdk: number | undefined;

	await new Promise<void>((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error('构建已取消。'));
			return;
		}
		yauzl.open(template.fullPath, { lazyEntries: true, decodeStrings: true, autoClose: true }, (openErr, zip) => {
			if (openErr || !zip) {
				reject(openErr ?? new Error(`无法打开模板 APK: ${template.fullPath}`));
				return;
			}
			let settled = false;
			const closeZip = () => {
				try {
					if (zip.isOpen) {
						zip.close();
					}
				} catch {
					// ignore close errors
				}
			};
			const fail = (err: unknown) => {
				if (settled) {
					return;
				}
				settled = true;
				signal?.removeEventListener('abort', onAbort);
				closeZip();
				reject(err instanceof Error ? err : new Error(String(err)));
			};
			const succeed = () => {
				if (settled) {
					return;
				}
				settled = true;
				signal?.removeEventListener('abort', onAbort);
				closeZip();
				resolve();
			};
			const onAbort = () => fail(new Error('构建已取消。'));
			signal?.addEventListener('abort', onAbort, { once: true });

			zip.on('error', fail);
			zip.on('end', succeed);
			zip.on('entry', (entry: yauzl.Entry) => {
				if (settled) {
					return;
				}
				if (signal?.aborted) {
					fail(new Error('构建已取消。'));
					return;
				}
				try {
					const name = entry.fileName;
					if (name.endsWith('/') || isOldSignatureEntry(name) || name.startsWith('assets/standalone_project/')) {
						zip.readEntry();
						return;
					}
					if (name === 'AndroidManifest.xml') {
						void readZipEntryDecompressed(zip, entry).then(raw => {
							if (settled) {
								return;
							}
							const detectedMinSdk = readAxmlMinSdkVersion(raw);
							if (detectedMinSdk !== undefined) {
								manifestMinSdk = detectedMinSdk;
							}
							const patched = patchAndroidManifestAxml(raw, {
								placeholderPackage: template.placeholderPackage,
								placeholderAppName: template.placeholderAppName,
								placeholderProjectName: template.placeholderProjectName,
								newPackage: applicationId,
								newAppName: appName,
								newProjectName: projectName,
								newVersionName: versionName,
								newVersionCode: versionCode,
							});
							outEntries.push({ name, data: patched, method: 8 });
							zip.readEntry();
						}).catch(fail);
						return;
					}
					if (iconAsset && template.launcherIconEntry && name === template.launcherIconEntry) {
						outEntries.push({
							name,
							data: iconAsset.data,
							method: entry.compressionMethod === 0 ? 0 : 8,
						});
						iconReplaced = true;
						zip.readEntry();
						return;
					}
					const isDeflate = entry.compressionMethod === 8;
					if (!isDeflate && entry.compressionMethod !== 0) {
						fail(new Error(`模板 APK 含不支持的压缩方式 (${entry.compressionMethod}): ${name}`));
						return;
					}
					void readZipEntryRaw(zip, entry).then(raw => {
						if (settled) {
							return;
						}
						outEntries.push({
							name,
							data: raw,
							method: isDeflate ? 8 : 0,
							alreadyCompressed: isDeflate,
							crc32: entry.crc32 >>> 0,
							uncompressedSize: entry.uncompressedSize,
						});
						zip.readEntry();
					}).catch(fail);
				} catch (syncErr) {
					fail(syncErr);
				}
			});
			zip.readEntry();
		});
	});

	throwIfAborted(signal);

	if (iconAsset && iconReplaced) {
		onLog(`[Template] 已替换桌面图标 -> ${template.launcherIconEntry}`);
	} else if (iconAsset && !iconReplaced) {
		onLog('[Template] 警告：模板未声明 launcherIconEntry，跳过桌面图标替换。');
	}

	// Append standalone_project assets.
	for (const rel of sortedRelPaths) {
		outEntries.push({
			name: `assets/standalone_project/${rel}`,
			data: fileDataMap.get(rel)!,
			method: 8,
		});
	}
	outEntries.push({ name: 'assets/standalone_project/standalone_manifest.txt', data: manifestBuf, method: 8 });
	outEntries.push({ name: 'assets/standalone_project/standalone_build_stamp.txt', data: Buffer.from(stampHex, 'utf8'), method: 8 });

	const abiTag = template.abis.join('_');
	const outDir = path.join(req.projectRoot, 'build');
	const outName = `${sanitizeFileName(projectName)}_standalone_${sanitizeFileName(versionName)}_${abiTag}.apk`;
	const outApkPath = path.join(outDir, outName);

	const effectiveSigning: ApkSigningOptions | undefined = signing || manifestMinSdk !== undefined
		? { ...signing, minSdkVersion: signing?.minSdkVersion ?? manifestMinSdk }
		: undefined;

	onLog(`[Template] 正在执行 ZIP 对齐并签名 -> ${outName}...`);
	const signRes = await buildAndSignApk(outEntries, outApkPath, effectiveSigning, {
		signal,
		onLog,
		release: req.release,
	});
	const elapsedMs = Date.now() - startedAt;
	onLog(`[Template] 打包完成 (${(elapsedMs / 1000).toFixed(2)}s, ${(signRes.bytes / 1024 / 1024).toFixed(2)} MB, signer=${signRes.signerMode})`);

	return {
		apkPath: outApkPath,
		bytes: signRes.bytes,
		elapsedMs,
		templateId: template.id,
		signerMode: signRes.signerMode,
		fileCount: sortedRelPaths.length,
		bytecodeCount,
		encryptedCount: obfuscatedCount,
	};
}
