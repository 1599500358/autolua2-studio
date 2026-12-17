/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as fsSync from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { fileURLToPath } from 'url';
import * as yauzl from 'yauzl';
import { IAutoLua2BuildRequest, resolveProjectPackageId } from '../common/autolua2.js';
import { AutoLuaPackageJson } from '../common/autolua2TypesModel.js';
import { ApkSigningOptions, ZipEntryInput, buildAndSignApk } from './apkSigner.js';
import { patchAndroidManifestAxml } from './axmlPatcher.js';
import { compileLuaToBytecode, encryptLuaScript, findLuacBinary, isEncryptedLua } from './luaCrypto.js';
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
}

function getCandidateResourceDirs(engineRepoPath?: string): string[] {
	const dirs = new Set<string>();
	try {
		const here = path.dirname(fileURLToPath(import.meta.url));
		dirs.add(path.resolve(here, '..', '..', '..', '..', '..', 'resources', 'autolua2'));
		dirs.add(path.resolve(here, '..', '..', '..', '..', '..', '..', 'resources', 'autolua2'));
	} catch {
		// Ignore if not running from file URL
	}
	dirs.add(path.join(process.cwd(), 'resources', 'autolua2'));
	dirs.add(path.join(path.dirname(process.execPath), 'resources', 'autolua2'));
	// When running from Electron's resources/app or out/
	dirs.add(path.resolve(process.cwd(), 'autolua2'));
	if (engineRepoPath?.trim()) {
		dirs.add(path.join(engineRepoPath.trim(), 'app', 'build', 'outputs', 'templates'));
		dirs.add(path.resolve(engineRepoPath.trim(), '..', 'autolua2-studio', 'resources', 'autolua2'));
	}
	return Array.from(dirs).filter(d => fsSync.existsSync(d));
}

export function listAvailableTemplates(engineRepoPath?: string): ResolvedTemplate[] {
	const results: ResolvedTemplate[] = [];
	const seen = new Set<string>();
	for (const resDir of getCandidateResourceDirs(engineRepoPath)) {
		const tplDir = path.join(resDir, 'templates');
		const manifestPath = path.join(tplDir, 'manifest.json');
		if (!fsSync.existsSync(manifestPath)) {
			continue;
		}
		try {
			const raw = fsSync.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
			const parsed = JSON.parse(raw) as { templates?: StandaloneTemplateMeta[] };
			if (!Array.isArray(parsed.templates)) { continue; }
			for (const item of parsed.templates) {
				const fullPath = path.join(tplDir, item.file);
				if (!fsSync.existsSync(fullPath)) { continue; }
				const key = `${item.variant}|${[...(item.abis || [item.abi])].sort().join(',')}|${Boolean(item.includeOcr)}`;
				if (seen.has(key)) { continue; }
				seen.add(key);
				results.push({ ...item, fullPath, resourcesDir: resDir });
			}
		} catch {
			// ignore malformed manifest
		}
	}
	return results;
}

export function resolveBundledAgent(engineRepoPath?: string): BundledAgentMeta | undefined {
	for (const resDir of getCandidateResourceDirs(engineRepoPath)) {
		const metaPath = path.join(resDir, 'agent-meta.json');
		if (!fsSync.existsSync(metaPath)) { continue; }
		try {
			const raw = fsSync.readFileSync(metaPath, 'utf8').replace(/^\uFEFF/, '');
			const parsed = JSON.parse(raw) as Partial<BundledAgentMeta>;
			if (!parsed.file) { continue; }
			const fullPath = path.join(resDir, parsed.file);
			if (!fsSync.existsSync(fullPath)) { continue; }
			return {
				file: parsed.file,
				fullPath,
				packageName: parsed.packageName || 'com.autolua.autolua2',
				versionName: parsed.versionName || '0.0.0',
				versionCode: typeof parsed.versionCode === 'number' ? parsed.versionCode : 1,
				variant: parsed.variant,
				abis: parsed.abis,
				bytes: parsed.bytes,
			};
		} catch {
			// ignore
		}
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
			zip.openReadStream(entry, { decompress: false } as unknown as yauzl.ZipFileOptions, cb);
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

function safeImageExt(filePath: string): string {
	const lower = filePath.toLowerCase();
	if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) { return 'jpg'; }
	if (lower.endsWith('.webp')) { return 'webp'; }
	return 'png';
}

function resolveFileBytes(projectRoot: string, spec: string | undefined): Promise<{ ext: string; data: Buffer; isExternal: boolean } | undefined> {
	const trimmed = spec?.trim();
	if (!trimmed) { return Promise.resolve(undefined); }
	const isAbs = path.isAbsolute(trimmed);
	const full = isAbs ? trimmed : path.resolve(projectRoot, trimmed);
	const relCheck = path.relative(projectRoot, full);
	const isExternal = isAbs && (relCheck.startsWith('..') || path.isAbsolute(relCheck));
	return fs.readFile(full)
		.then(data => ({ ext: safeImageExt(full), data, isExternal }))
		.catch(() => undefined);
}

export interface RepackageResult {
	readonly apkPath: string;
	readonly bytes: number;
	readonly elapsedMs: number;
	readonly templateId: string;
	readonly signerMode: 'apksigner' | 'builtin-pem' | 'builtin-debug';
	readonly fileCount: number;
	readonly bytecodeCount: number;
	readonly encryptedCount: number;
}

export async function repackageStandaloneApk(
	req: IAutoLua2BuildRequest,
	excludePatterns: readonly string[],
	onLog: (line: string) => void,
	signing?: ApkSigningOptions
): Promise<RepackageResult> {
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

	onLog(`[Template] 使用模板: ${template.id} (${path.basename(template.fullPath)}, ${(template.bytes / 1024 / 1024).toFixed(2)} MB)`);

	const pkgPath = path.join(req.projectRoot, 'package.json');
	const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as AutoLuaPackageJson;
	const projectName = (pkg.name || 'standalone').trim() || 'standalone';
	const appName = (req.appName?.trim() || pkg.android?.appName?.trim() || projectName);
	const applicationId = (req.applicationId?.trim() || resolveProjectPackageId(pkg));
	const versionName = (req.versionName?.trim() || pkg.version?.trim() || '1.0.0');
	const versionCode = Math.max(1, Math.trunc(req.versionCode ?? pkg.android?.versionCode ?? 1));
	const launchMode = req.launchMode ?? pkg.android?.launchMode ?? 'showUiThenRun';
	const preserveConfigPaths = (req.preserveConfigPaths && req.preserveConfigPaths.length > 0)
		? [...req.preserveConfigPaths]
		: (pkg.android?.preserveConfigPaths && pkg.android.preserveConfigPaths.length > 0
			? [...pkg.android.preserveConfigPaths]
			: ['res/config.json']);

	const wantBytecode = Boolean(req.bytecode ?? pkg.build?.bytecode);
	const wantEncrypt = Boolean(req.encrypt ?? pkg.build?.encrypt);
	const luacBin = wantBytecode ? findLuacBinary([template.resourcesDir]) : undefined;
	if (wantBytecode && !luacBin) {
		onLog('[Template] 警告：已勾选字节码编译，但未找到 luac 5.4 可执行文件（可放入 resources/autolua2/luac.exe），将跳过字节码编译。');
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
			encrypt: wantEncrypt,
		},
	};

	const projectFiles = (await collectProjectFiles(req.projectRoot, excludePatterns))
		.filter(rel => rel !== 'standalone_build_stamp.txt' && rel !== 'standalone_manifest.txt');
	const fileDataMap = new Map<string, Buffer>();

	let bytecodeCount = 0;
	let encryptedCount = 0;

	for (const rel of projectFiles) {
		if (rel === 'package.json') {
			continue; // inserted below after brand asset checks
		}
		let data: Buffer = await fs.readFile(path.join(req.projectRoot, rel));
		const isEngineLua = rel.startsWith('src/') && rel.toLowerCase().endsWith('.lua');
		if (isEngineLua && (wantBytecode || wantEncrypt) && !isEncryptedLua(data)) {
			let isBc = false;
			if (wantBytecode && luacBin) {
				data = await compileLuaToBytecode(luacBin, data, rel);
				isBc = true;
				bytecodeCount++;
			}
			if (wantEncrypt) {
				data = encryptLuaScript(data, rel, isBc);
				encryptedCount++;
			}
		}
		fileDataMap.set(rel, data);
	}

	// Resolve brand assets (icon replaces template launcher drawable; splash/float copied if external).
	const iconAsset = await resolveFileBytes(req.projectRoot, req.icon ?? pkg.android?.icon);
	const splashAsset = await resolveFileBytes(req.projectRoot, req.splash ?? pkg.android?.splash);
	const floatIconAsset = await resolveFileBytes(req.projectRoot, req.floatIcon ?? pkg.float?.icon);

	if (splashAsset?.isExternal) {
		const rel = `res/brand/_splash.${splashAsset.ext}`;
		fileDataMap.set(rel, splashAsset.data);
		bundledPkg.android!.splash = rel;
	} else if (req.splash?.trim()) {
		bundledPkg.android!.splash = req.splash.trim().replace(/\\/g, '/');
	}
	if (floatIconAsset?.isExternal) {
		const rel = `res/brand/_float.${floatIconAsset.ext}`;
		fileDataMap.set(rel, floatIconAsset.data);
		bundledPkg.float!.icon = rel;
	} else if (req.floatIcon?.trim()) {
		bundledPkg.float!.icon = req.floatIcon.trim().replace(/\\/g, '/');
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
	onLog(`[Template] 已收集 ${sortedRelPaths.length} 个项目文件 (bytecode=${bytecodeCount}, encrypted=${encryptedCount}, stamp=${stampHex.slice(0, 12)})`);

	// Read template APK via yauzl, streaming unchanged entries without re-compression.
	const outEntries: ZipEntryInput[] = [];
	let iconReplaced = false;

	await new Promise<void>((resolve, reject) => {
		yauzl.open(template.fullPath, { lazyEntries: true, decodeStrings: true, autoClose: true }, (openErr, zip) => {
			if (openErr || !zip) {
				reject(openErr ?? new Error(`无法打开模板 APK: ${template.fullPath}`));
				return;
			}
			zip.on('error', reject);
			zip.on('end', () => resolve());
			zip.on('entry', (entry: yauzl.Entry) => {
				const name = entry.fileName;
				if (name.endsWith('/') || isOldSignatureEntry(name) || name.startsWith('assets/standalone_project/')) {
					zip.readEntry();
					return;
				}
				if (name === 'AndroidManifest.xml') {
					void readZipEntryDecompressed(zip, entry).then(raw => {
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
					}, reject);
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
					reject(new Error(`模板 APK 含不支持的压缩方式 (${entry.compressionMethod}): ${name}`));
					return;
				}
				void readZipEntryRaw(zip, entry).then(raw => {
					outEntries.push({
						name,
						data: raw,
						method: isDeflate ? 8 : 0,
						alreadyCompressed: isDeflate,
						crc32: entry.crc32 >>> 0,
						uncompressedSize: entry.uncompressedSize,
					});
					zip.readEntry();
				}, reject);
			});
			zip.readEntry();
		});
	});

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

	onLog(`[Template] 正在执行 ZIP 对齐并签名 -> ${outName}...`);
	const signRes = await buildAndSignApk(outEntries, outApkPath, signing);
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
		encryptedCount,
	};
}
