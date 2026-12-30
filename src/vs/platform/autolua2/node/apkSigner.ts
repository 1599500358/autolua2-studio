/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Zero-SDK aligned APK ZIP writer + APK Signature Scheme v1 (JAR) & v2 (APK Sig Block 42) signer,
// with optional delegation to Android SDK `apksigner` when signing with a custom JKS/PKCS12 keystore.
//
// Scope notes:
// - Only v1 + v2 are produced. APK Signature Scheme v3/v3.1 (key rotation) is intentionally out of scope.
// - ZIP64 is not supported: archives with > 65535 entries or any offset/size >= 4 GiB are rejected with
//   a descriptive error (Android APKs never need ZIP64 in practice).

import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fsSync from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { buildCmdLine, compareVersionStrings, findJavaExecutable, getAndroidSdkRoots, getSystem32Exe } from './toolPaths.js';

export interface ZipEntryInput {
	readonly name: string;
	/** Raw payload bytes: uncompressed when method===0, raw deflate when method===8 and alreadyCompressed===true. */
	readonly data: Buffer;
	readonly method: 0 | 8;
	readonly alreadyCompressed?: boolean;
	readonly crc32?: number;
	readonly uncompressedSize?: number;
}

export interface ApkSigningOptions {
	readonly keystorePath?: string;
	readonly keystorePassword?: string;
	readonly keyAlias?: string;
	readonly keyPassword?: string;
	readonly certPemPath?: string;
	readonly privateKeyPemPath?: string;
	/**
	 * minSdkVersion passed to `apksigner --min-sdk-version`. Callers should derive it from the APK's
	 * AndroidManifest (see axmlPatcher.readAxmlMinSdkVersion); falls back to 22 (the engine's minSdk).
	 */
	readonly minSdkVersion?: number;
}

export interface BuildAndSignOptions {
	readonly signal?: AbortSignal;
	readonly onLog?: (line: string) => void;
	/** True when building a Release APK; emits a warning if falling back to the built-in debug key. */
	readonly release?: boolean;
}

/** Default minSdkVersion if the template manifest cannot be read (matches app/build.gradle.kts minSdk). */
const DEFAULT_MIN_SDK = 22;

// ==================== CRC-32 ====================

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
	let c = i;
	for (let k = 0; k < 8; k++) {
		c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
	}
	CRC_TABLE[i] = c >>> 0;
}

export function crc32(buf: Buffer): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) {
		c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

// ==================== Aligned ZIP Writer ====================

const DOS_TIME = 0x0000;
const DOS_DATE = 0x5421; // 2022-01-01 deterministic timestamp

const ZIP_MAX_ENTRIES = 0xffff;
const ZIP_MAX_U32 = 0xffffffff;
/** Extra-field header id used by zipalign/apksigner to record the alignment of a stored entry. */
const ALIGNMENT_EXTRA_ID = 0xd935;
const ALIGNMENT_EXTRA_MIN_LEN = 6; // id(2) + size(2) + alignment(2)
/** Android 15+ devices may use 16 KiB pages; uncompressed native libraries must be 16 KiB aligned. */
const SO_ALIGNMENT = 16384;

function alignmentForEntry(name: string, method: 0 | 8): number {
	if (method !== 0) {
		return 1;
	}
	if (name.endsWith('.so')) {
		return SO_ALIGNMENT;
	}
	return 4;
}

/**
 * Builds a 0xD935 alignment extra field whose total length makes `dataStartNoExtra + length` a
 * multiple of `align` (length >= 6). Returns an empty buffer for unaligned (deflated) entries.
 */
function makeAlignmentExtra(dataStartNoExtra: number, align: number): Buffer {
	if (align <= 1) {
		return Buffer.alloc(0);
	}
	const pad = (align - ((dataStartNoExtra + ALIGNMENT_EXTRA_MIN_LEN) % align)) % align;
	const extra = Buffer.alloc(ALIGNMENT_EXTRA_MIN_LEN + pad, 0);
	extra.writeUInt16LE(ALIGNMENT_EXTRA_ID, 0);
	extra.writeUInt16LE(extra.length - 4, 2);
	extra.writeUInt16LE(align, 4);
	return extra;
}

function assertZip32(value: number, what: string): void {
	if (value > ZIP_MAX_U32) {
		throw new Error(`APK 过大：${what} (${value}) 超出 ZIP32 上限 4 GiB，当前签名器不支持 ZIP64。`);
	}
}

export function writeAlignedZip(entries: readonly ZipEntryInput[]): {
	buffer: Buffer;
	centralDirOffset: number;
	centralDirSize: number;
	eocdOffset: number;
} {
	if (entries.length > ZIP_MAX_ENTRIES) {
		throw new Error(`APK 条目过多 (${entries.length} > ${ZIP_MAX_ENTRIES})，当前签名器不支持 ZIP64。`);
	}
	const parts: Buffer[] = [];
	const cdParts: Buffer[] = [];
	let offset = 0;

	for (const entry of entries) {
		const nameBuf = Buffer.from(entry.name, 'utf8');
		let compData: Buffer;
		let uncompSize: number;
		let entryCrc: number;

		if (entry.method === 8) {
			if (entry.alreadyCompressed) {
				if (entry.crc32 === undefined || entry.uncompressedSize === undefined) {
					throw new Error(`Compressed entry missing crc32/uncompressedSize: ${entry.name}`);
				}
				compData = entry.data;
				uncompSize = entry.uncompressedSize;
				entryCrc = entry.crc32 >>> 0;
			} else {
				uncompSize = entry.data.length;
				entryCrc = entry.crc32 !== undefined ? (entry.crc32 >>> 0) : crc32(entry.data);
				compData = zlib.deflateRawSync(entry.data, { level: 6 });
			}
		} else {
			compData = entry.data;
			uncompSize = entry.data.length;
			entryCrc = entry.crc32 !== undefined ? (entry.crc32 >>> 0) : crc32(entry.data);
		}

		const align = alignmentForEntry(entry.name, entry.method);
		const dataStartNoExtra = offset + 30 + nameBuf.length;
		const extraBuf = makeAlignmentExtra(dataStartNoExtra, align);
		if (nameBuf.length > 0xffff) {
			throw new Error(`ZIP 条目名过长: ${entry.name.slice(0, 80)}...`);
		}
		assertZip32(offset, `条目 ${entry.name} 的偏移`);
		assertZip32(compData.length, `条目 ${entry.name} 的压缩大小`);
		assertZip32(uncompSize, `条目 ${entry.name} 的原始大小`);

		const isUtf8 = !/^[\x00-\x7f]*$/.test(entry.name);
		const flags = isUtf8 ? 0x0800 : 0x0000;

		const lfh = Buffer.allocUnsafe(30);
		lfh.writeUInt32LE(0x04034b50, 0);
		lfh.writeUInt16LE(20, 4);
		lfh.writeUInt16LE(flags, 6);
		lfh.writeUInt16LE(entry.method, 8);
		lfh.writeUInt16LE(DOS_TIME, 10);
		lfh.writeUInt16LE(DOS_DATE, 12);
		lfh.writeUInt32LE(entryCrc, 14);
		lfh.writeUInt32LE(compData.length, 18);
		lfh.writeUInt32LE(uncompSize, 22);
		lfh.writeUInt16LE(nameBuf.length, 26);
		lfh.writeUInt16LE(extraBuf.length, 28);

		const localHeaderOffset = offset;
		parts.push(lfh, nameBuf, extraBuf, compData);
		offset += lfh.length + nameBuf.length + extraBuf.length + compData.length;

		const cdh = Buffer.allocUnsafe(46);
		cdh.writeUInt32LE(0x02014b50, 0);
		cdh.writeUInt16LE(20, 4);
		cdh.writeUInt16LE(20, 6);
		cdh.writeUInt16LE(flags, 8);
		cdh.writeUInt16LE(entry.method, 10);
		cdh.writeUInt16LE(DOS_TIME, 12);
		cdh.writeUInt16LE(DOS_DATE, 14);
		cdh.writeUInt32LE(entryCrc, 16);
		cdh.writeUInt32LE(compData.length, 20);
		cdh.writeUInt32LE(uncompSize, 24);
		cdh.writeUInt16LE(nameBuf.length, 28);
		cdh.writeUInt16LE(0, 30); // extra length in CD
		cdh.writeUInt16LE(0, 32); // comment length
		cdh.writeUInt16LE(0, 34); // disk start
		cdh.writeUInt16LE(0, 36); // internal attrs
		cdh.writeUInt32LE(0, 38); // external attrs
		cdh.writeUInt32LE(localHeaderOffset, 42);
		cdParts.push(cdh, nameBuf);
	}

	const centralDirOffset = offset;
	let centralDirSize = 0;
	for (const p of cdParts) {
		centralDirSize += p.length;
		parts.push(p);
	}
	const eocdOffset = centralDirOffset + centralDirSize;
	assertZip32(centralDirOffset, '中央目录偏移');
	assertZip32(centralDirSize, '中央目录大小');

	const eocd = Buffer.allocUnsafe(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(centralDirSize, 12);
	eocd.writeUInt32LE(centralDirOffset, 16);
	eocd.writeUInt16LE(0, 20);
	parts.push(eocd);

	return {
		buffer: Buffer.concat(parts, eocdOffset + 22),
		centralDirOffset,
		centralDirSize,
		eocdOffset,
	};
}

// ==================== Minimal ASN.1 DER (Self-Signed X.509 & PKCS#7) ====================

function derLen(len: number): Buffer {
	if (len < 0x80) {
		return Buffer.from([len]);
	}
	const bytes: number[] = [];
	let v = len;
	while (v > 0) {
		bytes.unshift(v & 0xff);
		v >>>= 8;
	}
	return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
	return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(items: readonly Buffer[]): Buffer {
	return derTag(0x30, Buffer.concat(items));
}

function derSet(items: readonly Buffer[]): Buffer {
	return derTag(0x31, Buffer.concat(items));
}

function derInt(bytes: Buffer): Buffer {
	let i = 0;
	while (i < bytes.length - 1 && bytes[i] === 0) { i++; }
	const trimmed = bytes.subarray(i);
	const body = (trimmed[0] & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), trimmed]) : trimmed;
	return derTag(0x02, body);
}

function derIntSmall(n: number): Buffer {
	return derInt(Buffer.from([n]));
}

function derOctet(buf: Buffer): Buffer {
	return derTag(0x04, buf);
}

function derBitString(buf: Buffer): Buffer {
	return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derNull(): Buffer {
	return Buffer.from([0x05, 0x00]);
}

function derOid(oid: string): Buffer {
	const nums = oid.split('.').map(Number);
	const out: number[] = [nums[0] * 40 + nums[1]];
	for (let i = 2; i < nums.length; i++) {
		let v = nums[i];
		const enc: number[] = [v & 0x7f];
		v >>>= 7;
		while (v > 0) {
			enc.unshift((v & 0x7f) | 0x80);
			v >>>= 7;
		}
		out.push(...enc);
	}
	return derTag(0x06, Buffer.from(out));
}

function derCtx(tagNum: number, constructed: boolean, content: Buffer): Buffer {
	return derTag(0x80 | (constructed ? 0x20 : 0x00) | (tagNum & 0x1f), content);
}

function derUtf8(str: string): Buffer {
	return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derUtcTime(date: Date): Buffer {
	const pad = (n: number) => String(n).padStart(2, '0');
	const yy = pad(date.getUTCFullYear() % 100);
	const mm = pad(date.getUTCMonth() + 1);
	const dd = pad(date.getUTCDate());
	const hh = pad(date.getUTCHours());
	const mi = pad(date.getUTCMinutes());
	const ss = pad(date.getUTCSeconds());
	return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

const OID_RSA_ENCRYPTION = '1.2.840.113549.1.1.1';
const OID_SHA256_WITH_RSA = '1.2.840.113549.1.1.11';
const OID_SHA256 = '2.16.840.1.101.3.4.2.1';
const OID_PKCS7_DATA = '1.2.840.113549.1.7.1';
const OID_PKCS7_SIGNED_DATA = '1.2.840.113549.1.7.2';
const OID_CN = '2.5.4.3';
const OID_O = '2.5.4.10';

export interface SigningIdentity {
	readonly privateKey: crypto.KeyObject;
	readonly publicKeyDer: Buffer;
	readonly certDer: Buffer;
	readonly serialDer: Buffer;
	readonly issuerDer: Buffer;
}

/** Builds a self-signed X.509 v3 certificate + signing identity for an RSA key pair (exported for testing). */
export function buildSelfSignedIdentity(privateKey: crypto.KeyObject, publicKeyDer: Buffer): SigningIdentity {
	const serialBytes = crypto.randomBytes(16);
	serialBytes[0] &= 0x7f;
	if (serialBytes[0] === 0) { serialBytes[0] = 1; }
	const serialDer = derInt(serialBytes);

	const rdnO = derSet([derSeq([derOid(OID_O), derUtf8('AutoLua2 Studio')])]);
	const rdnCn = derSet([derSeq([derOid(OID_CN), derUtf8('AutoLua2 Debug Signing')])]);
	const issuerDer = derSeq([rdnO, rdnCn]);

	const notBefore = new Date(Date.UTC(2024, 0, 1, 0, 0, 0));
	const notAfter = new Date(Date.UTC(2049, 11, 31, 23, 59, 59));
	const algId = derSeq([derOid(OID_SHA256_WITH_RSA), derNull()]);

	const tbs = derSeq([
		derCtx(0, true, derIntSmall(2)), // v3
		serialDer,
		algId,
		issuerDer,
		derSeq([derUtcTime(notBefore), derUtcTime(notAfter)]),
		issuerDer,
		publicKeyDer,
	]);

	const sig = crypto.sign('sha256', tbs, privateKey);
	const certDer = derSeq([tbs, algId, derBitString(sig)]);
	return { privateKey, publicKeyDer, certDer, serialDer, issuerDer };
}

export interface DerElement {
	readonly tag: number;
	readonly contentStart: number;
	readonly end: number;
	readonly raw: Buffer;
}

/**
 * Bounds-checked single DER TLV reader. Rejects high-tag-number form, indefinite lengths, length
 * fields longer than 4 bytes and elements that extend beyond `limit`.
 */
export function readDerElement(buf: Buffer, pos: number, limit: number = buf.length): DerElement {
	if (limit > buf.length) {
		limit = buf.length;
	}
	if (pos < 0 || pos + 2 > limit) {
		throw new Error(`DER 解析失败：偏移 ${pos} 处数据不足`);
	}
	const tag = buf[pos];
	if ((tag & 0x1f) === 0x1f) {
		throw new Error(`DER 解析失败：不支持的高位 tag (偏移 ${pos})`);
	}
	const lenByte = buf[pos + 1];
	let len = 0;
	let contentStart = pos + 2;
	if ((lenByte & 0x80) === 0) {
		len = lenByte;
	} else {
		const numBytes = lenByte & 0x7f;
		if (numBytes === 0 || numBytes > 4) {
			throw new Error(`DER 解析失败：不支持的长度编码 (偏移 ${pos})`);
		}
		if (pos + 2 + numBytes > limit) {
			throw new Error(`DER 解析失败：长度字段越界 (偏移 ${pos})`);
		}
		for (let i = 0; i < numBytes; i++) {
			len = len * 256 + buf[pos + 2 + i];
		}
		contentStart = pos + 2 + numBytes;
	}
	const end = contentStart + len;
	if (end > limit) {
		throw new Error(`DER 解析失败：元素长度 ${len} 超出边界 (偏移 ${pos})`);
	}
	return { tag, contentStart, end, raw: buf.subarray(pos, end) };
}

function expectDerTag(el: DerElement, tag: number, what: string): DerElement {
	if (el.tag !== tag) {
		throw new Error(`证书结构无效：${what} 应为 tag 0x${tag.toString(16)}，实际为 0x${el.tag.toString(16)}`);
	}
	return el;
}

/** Extracts the DER-encoded serialNumber INTEGER and issuer Name from an X.509 certificate (bounds-checked). */
export function extractCertFields(certDer: Buffer): { serialDer: Buffer; issuerDer: Buffer } {
	const outer = expectDerTag(readDerElement(certDer, 0), 0x30, 'Certificate');
	if (outer.end !== certDer.length) {
		throw new Error('证书结构无效：Certificate 后存在多余数据');
	}
	const tbs = expectDerTag(readDerElement(certDer, outer.contentStart, outer.end), 0x30, 'TBSCertificate');
	let el = readDerElement(certDer, tbs.contentStart, tbs.end);
	if (el.tag === 0xa0) {
		el = readDerElement(certDer, el.end, tbs.end); // skip optional [0] version
	}
	const serial = expectDerTag(el, 0x02, 'serialNumber');
	const sigAlg = expectDerTag(readDerElement(certDer, serial.end, tbs.end), 0x30, 'signature AlgorithmIdentifier');
	const issuer = expectDerTag(readDerElement(certDer, sigAlg.end, tbs.end), 0x30, 'issuer');
	return { serialDer: Buffer.from(serial.raw), issuerDer: Buffer.from(issuer.raw) };
}

/** Returns the first `-----BEGIN CERTIFICATE-----` block of a PEM bundle (ignores chain certificates). */
export function firstPemCertificate(pem: string): string {
	const m = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pem);
	if (!m) {
		throw new Error('PEM 文件中未找到 "-----BEGIN CERTIFICATE-----" 证书块。');
	}
	return m[0];
}

/**
 * Builds a signing identity from a certificate and private key, verifying that they match and that
 * the key is RSA (the built-in signer only emits RSA PKCS#1 v1.5 / SHA-256 signatures).
 */
export function identityFromCertAndKey(cert: crypto.X509Certificate, privateKey: crypto.KeyObject): SigningIdentity {
	if (privateKey.asymmetricKeyType !== 'rsa') {
		throw new Error(`内置签名器仅支持 RSA 私钥，当前为 ${privateKey.asymmetricKeyType ?? 'unknown'}。请改用 JKS/PKCS12 + apksigner。`);
	}
	if (!cert.checkPrivateKey(privateKey)) {
		throw new Error('证书与私钥不匹配（公钥不一致）。');
	}
	const certDer = Buffer.from(cert.raw);
	const publicKeyDer = cert.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
	const { serialDer, issuerDer } = extractCertFields(certDer);
	return { privateKey, publicKeyDer, certDer, serialDer, issuerDer };
}

function errorCode(err: unknown): string | undefined {
	return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined;
}

function parseDebugIdentity(raw: string): SigningIdentity {
	const parsed = JSON.parse(raw) as { privateKeyPem?: unknown; certDerBase64?: unknown };
	if (typeof parsed.privateKeyPem !== 'string' || typeof parsed.certDerBase64 !== 'string') {
		throw new Error('缺少 privateKeyPem / certDerBase64 字段');
	}
	const privateKey = crypto.createPrivateKey(parsed.privateKeyPem);
	const cert = new crypto.X509Certificate(Buffer.from(parsed.certDerBase64, 'base64'));
	return identityFromCertAndKey(cert, privateKey);
}

/**
 * Loads (or creates once) the per-user debug signing identity in ~/.autolua2-studio/debug-signing.json.
 *
 * The private key is stored as unencrypted PKCS#8 PEM (file mode 0600) — it is a *debug* key, like
 * Android Studio's ~/.android/debug.keystore. A corrupt file is never silently overwritten (that would
 * change the signing key and break upgrade installs); it is moved aside to `.bak-<timestamp>` and an
 * error is raised. Creation uses `wx` so concurrent builds cannot clobber each other's key.
 */
async function loadOrCreateDebugIdentity(onLog?: (line: string) => void): Promise<SigningIdentity> {
	const dir = path.join(os.homedir(), '.autolua2-studio');
	const cachePath = path.join(dir, 'debug-signing.json');
	let existing: string | undefined;
	try {
		existing = await fs.readFile(cachePath, 'utf8');
	} catch (err) {
		if (errorCode(err) !== 'ENOENT') {
			throw new Error(`无法读取调试签名文件 ${cachePath}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	if (existing !== undefined) {
		try {
			return parseDebugIdentity(existing);
		} catch (parseErr) {
			const backup = `${cachePath}.bak-${Date.now()}`;
			let moved = false;
			try {
				await fs.rename(cachePath, backup);
				moved = true;
			} catch {
				// leave in place
			}
			const reason = parseErr instanceof Error ? parseErr.message : String(parseErr);
			throw new Error(
				`调试签名文件已损坏 (${reason}): ${cachePath}。` +
				(moved ? `已备份为 ${backup}，重新构建将生成新的调试密钥（设备上已安装的旧版 APK 需先卸载才能覆盖安装）。` : '请手动检查或删除该文件后重试。')
			);
		}
	}

	const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
	const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
	const identity = buildSelfSignedIdentity(privateKey, publicKeyDer);
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	try {
		await fs.writeFile(cachePath, JSON.stringify({
			privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
			certDerBase64: identity.certDer.toString('base64'),
			createdAt: new Date().toISOString(),
		}, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
	} catch (err) {
		if (errorCode(err) === 'EEXIST') {
			// Another build created it concurrently: use theirs so every APK shares one debug key.
			return parseDebugIdentity(await fs.readFile(cachePath, 'utf8'));
		}
		throw err;
	}
	onLog?.(`[Sign] 已生成新的调试签名密钥: ${cachePath}`);
	return identity;
}

async function loadPemIdentity(certPemPath: string, privateKeyPemPath: string): Promise<SigningIdentity> {
	const certPem = await fs.readFile(certPemPath, 'utf8');
	const keyPem = await fs.readFile(privateKeyPemPath, 'utf8');
	let cert: crypto.X509Certificate;
	try {
		cert = new crypto.X509Certificate(firstPemCertificate(certPem));
	} catch (err) {
		throw new Error(`无法解析证书 ${certPemPath}: ${err instanceof Error ? err.message : String(err)}`);
	}
	let privateKey: crypto.KeyObject;
	try {
		privateKey = crypto.createPrivateKey(keyPem);
	} catch (err) {
		throw new Error(`无法解析私钥 ${privateKeyPemPath}: ${err instanceof Error ? err.message : String(err)}`);
	}
	return identityFromCertAndKey(cert, privateKey);
}

// ==================== v1 JAR Signing ====================

function wrapManifestLine(line: string): string {
	const buf = Buffer.from(line, 'utf8');
	if (buf.length <= 70) {
		return `${line}\r\n`;
	}
	let out = '';
	let cur = '';
	let curBytes = 0;
	let limit = 70;
	for (const ch of line) {
		const cb = Buffer.byteLength(ch, 'utf8');
		if (curBytes + cb > limit && cur.length > 0) {
			out += `${cur}\r\n `;
			cur = ch;
			curBytes = cb;
			limit = 69;
		} else {
			cur += ch;
			curBytes += cb;
		}
	}
	if (cur.length > 0) {
		out += `${cur}\r\n`;
	}
	return out;
}

function sha256Base64(data: Buffer): string {
	return crypto.createHash('sha256').update(data).digest('base64');
}

function buildPkcs7Block(sfBytes: Buffer, id: SigningIdentity): Buffer {
	const signature = crypto.sign('sha256', sfBytes, id.privateKey);
	const sha256Alg = derSeq([derOid(OID_SHA256), derNull()]);
	const rsaAlg = derSeq([derOid(OID_RSA_ENCRYPTION), derNull()]);
	const issuerAndSerial = derSeq([id.issuerDer, id.serialDer]);
	const signerInfo = derSeq([
		derIntSmall(1),
		issuerAndSerial,
		sha256Alg,
		rsaAlg,
		derOctet(signature),
	]);
	const signedData = derSeq([
		derIntSmall(1),
		derSet([sha256Alg]),
		derSeq([derOid(OID_PKCS7_DATA)]),
		derCtx(0, true, id.certDer),
		derSet([signerInfo]),
	]);
	return derSeq([
		derOid(OID_PKCS7_SIGNED_DATA),
		derCtx(0, true, signedData),
	]);
}

function addV1SignatureEntries(entries: ZipEntryInput[], id: SigningIdentity): ZipEntryInput[] {
	const mainHeader = 'Manifest-Version: 1.0\r\nCreated-By: AutoLua2 Studio\r\n\r\n';
	const mfSections: string[] = [mainHeader];
	const sfSections: string[] = [
		'Signature-Version: 1.0\r\n' +
		'Created-By: AutoLua2 Studio\r\n' +
		'X-Android-APK-Signed: 2\r\n' +
		`SHA-256-Digest-Manifest-Main-Attributes: ${sha256Base64(Buffer.from(mainHeader, 'utf8'))}\r\n`,
	];

	for (const entry of entries) {
		if (entry.name.startsWith('META-INF/') && !entry.name.startsWith('META-INF/services/')) {
			const upper = entry.name.toUpperCase();
			if (upper === 'META-INF/MANIFEST.MF' || upper.endsWith('.SF') || upper.endsWith('.RSA') || upper.endsWith('.DSA') || upper.endsWith('.EC')) {
				continue;
			}
		}
		const plain = (entry.method === 8 && entry.alreadyCompressed)
			? zlib.inflateRawSync(entry.data)
			: entry.data;
		const section = wrapManifestLine(`Name: ${entry.name}`) +
			wrapManifestLine(`SHA-256-Digest: ${sha256Base64(plain)}`) +
			'\r\n';
		mfSections.push(section);
		sfSections.push(
			wrapManifestLine(`Name: ${entry.name}`) +
			wrapManifestLine(`SHA-256-Digest: ${sha256Base64(Buffer.from(section, 'utf8'))}`) +
			'\r\n'
		);
	}

	const mfBuf = Buffer.from(mfSections.join(''), 'utf8');
	const sfHeaderWithManifest = sfSections[0] +
		`SHA-256-Digest-Manifest: ${sha256Base64(mfBuf)}\r\n\r\n`;
	const sfBuf = Buffer.from(sfHeaderWithManifest + sfSections.slice(1).join(''), 'utf8');
	const rsaBuf = buildPkcs7Block(sfBuf, id);

	return [
		...entries,
		{ name: 'META-INF/MANIFEST.MF', data: mfBuf, method: 8 },
		{ name: 'META-INF/CERT.SF', data: sfBuf, method: 8 },
		{ name: 'META-INF/CERT.RSA', data: rsaBuf, method: 8 },
	];
}

// ==================== v2 APK Signing Block (APK Sig Block 42) ====================

const APK_SIG_V2_BLOCK_ID = 0x7109871a;
const SIG_ALG_RSA_PKCS1_V1_5_SHA256 = 0x0103;
const CHUNK_SIZE = 1024 * 1024; // 1 MiB
const APK_SIG_MAGIC = Buffer.from('APK Sig Block 42', 'ascii');

function lenPrefixed(buf: Buffer): Buffer {
	const hdr = Buffer.allocUnsafe(4);
	hdr.writeUInt32LE(buf.length, 0);
	return Buffer.concat([hdr, buf]);
}

function computeV2ChunkedSha256(sections: readonly Buffer[]): Buffer {
	const chunkDigests: Buffer[] = [];
	const prefix = Buffer.allocUnsafe(5);
	prefix[0] = 0xa5;
	for (const sec of sections) {
		for (let off = 0; off < sec.length; off += CHUNK_SIZE) {
			const end = Math.min(sec.length, off + CHUNK_SIZE);
			const slice = sec.subarray(off, end);
			prefix.writeUInt32LE(slice.length, 1);
			const d = crypto.createHash('sha256').update(prefix).update(slice).digest();
			chunkDigests.push(d);
		}
	}
	const topPrefix = Buffer.allocUnsafe(5);
	topPrefix[0] = 0x5a;
	topPrefix.writeUInt32LE(chunkDigests.length, 1);
	const top = crypto.createHash('sha256').update(topPrefix);
	for (const d of chunkDigests) {
		top.update(d);
	}
	return top.digest();
}

function insertV2SigningBlock(zipBuf: Buffer, cdOffset: number, eocdOffset: number, id: SigningIdentity): Buffer {
	const sec1 = zipBuf.subarray(0, cdOffset);
	const sec3 = zipBuf.subarray(cdOffset, eocdOffset);
	const sec4ForDigest = Buffer.from(zipBuf.subarray(eocdOffset));
	// Per APK Signature Scheme v2 spec, EOCD centralDirOffset points to the start of the signing block (== original cdOffset).
	sec4ForDigest.writeUInt32LE(cdOffset, 16);
	const digest = computeV2ChunkedSha256([sec1, sec3, sec4ForDigest]);

	const digestEntry = (() => {
		const alg = Buffer.allocUnsafe(4);
		alg.writeUInt32LE(SIG_ALG_RSA_PKCS1_V1_5_SHA256, 0);
		return lenPrefixed(Buffer.concat([alg, lenPrefixed(digest)]));
	})();
	const digestsSeq = lenPrefixed(digestEntry);
	const certsSeq = lenPrefixed(lenPrefixed(id.certDer));
	const additionalAttrs = lenPrefixed(Buffer.alloc(0));
	const signedData = Buffer.concat([digestsSeq, certsSeq, additionalAttrs]);

	const rawSig = crypto.sign('sha256', signedData, id.privateKey);
	const sigEntry = (() => {
		const alg = Buffer.allocUnsafe(4);
		alg.writeUInt32LE(SIG_ALG_RSA_PKCS1_V1_5_SHA256, 0);
		return lenPrefixed(Buffer.concat([alg, lenPrefixed(rawSig)]));
	})();
	const signaturesSeq = lenPrefixed(sigEntry);
	const pubKey = lenPrefixed(id.publicKeyDer);
	const signer = lenPrefixed(Buffer.concat([lenPrefixed(signedData), signaturesSeq, pubKey]));
	const v2Value = lenPrefixed(signer);

	// ID-value pair: [uint64 len = 4 + v2Value.length][uint32 id][v2Value]
	const pairHdr = Buffer.allocUnsafe(12);
	pairHdr.writeBigUInt64LE(BigInt(4 + v2Value.length), 0);
	pairHdr.writeUInt32LE(APK_SIG_V2_BLOCK_ID, 8);
	const pair = Buffer.concat([pairHdr, v2Value]);

	// Pad the APK Signing Block total size so the Central Directory sits on a 4096-byte boundary (clean & spec-friendly).
	const minBlockSize = 8 + pair.length + 8 + 16;
	let totalBlockSize = minBlockSize;
	const rem = (cdOffset + totalBlockSize) % 4096;
	if (rem !== 0) {
		const needed = 4096 - rem;
		if (needed >= 12) {
			totalBlockSize += needed;
		} else {
			totalBlockSize += needed + 4096;
		}
	}
	const extraPadBytes = totalBlockSize - minBlockSize;
	let padPair: Buffer = Buffer.alloc(0);
	if (extraPadBytes >= 12) {
		// VERITY_PADDING_BLOCK_ID = 0x42726577
		padPair = Buffer.alloc(extraPadBytes, 0);
		padPair.writeBigUInt64LE(BigInt(extraPadBytes - 8), 0);
		padPair.writeUInt32LE(0x42726577, 8);
	}

	const sizeOfBlock = BigInt(totalBlockSize - 8);
	const leadingSize = Buffer.allocUnsafe(8);
	leadingSize.writeBigUInt64LE(sizeOfBlock, 0);
	const trailingSize = Buffer.allocUnsafe(8);
	trailingSize.writeBigUInt64LE(sizeOfBlock, 0);
	const sigBlock = Buffer.concat([leadingSize, pair, padPair, trailingSize, APK_SIG_MAGIC], totalBlockSize);

	const finalEocd = Buffer.from(zipBuf.subarray(eocdOffset));
	assertZip32(cdOffset + totalBlockSize, '签名后中央目录偏移');
	finalEocd.writeUInt32LE(cdOffset + totalBlockSize, 16);

	return Buffer.concat([sec1, sigBlock, sec3, finalEocd]);
}

// ==================== SDK apksigner helper ====================

/**
 * Locates Android SDK `apksigner`: ANDROID_HOME / ANDROID_SDK_ROOT / default SDK build-tools first
 * (newest version by numeric compare), then optional `extraDirs`. Never searches the current directory.
 */
export function findApkSigner(extraDirs: readonly string[] = []): string | undefined {
	const exe = process.platform === 'win32' ? 'apksigner.bat' : 'apksigner';
	for (const sdk of getAndroidSdkRoots()) {
		const bt = path.join(sdk, 'build-tools');
		try {
			if (!fsSync.existsSync(bt)) { continue; }
			const versions = fsSync.readdirSync(bt, { withFileTypes: true })
				.filter(e => e.isDirectory())
				.map(e => e.name)
				.sort(compareVersionStrings)
				.reverse();
			for (const v of versions) {
				const cand = path.join(bt, v, exe);
				if (fsSync.existsSync(cand)) { return cand; }
			}
		} catch {
			// ignore
		}
	}
	for (const d of extraDirs) {
		if (!path.isAbsolute(d)) { continue; }
		const full = path.join(d, exe);
		if (fsSync.existsSync(full)) { return full; }
	}
	return undefined;
}

const APKSIGNER_TIMEOUT_MS = 5 * 60 * 1000;

async function runApkSignerCli(
	apkSignerPath: string,
	inApk: string,
	outApk: string,
	opts: ApkSigningOptions,
	signal?: AbortSignal
): Promise<void> {
	const keystorePath = opts.keystorePath?.trim();
	if (!keystorePath) {
		throw new Error('未指定 Keystore 路径。');
	}
	const minSdk = typeof opts.minSdkVersion === 'number' && Number.isInteger(opts.minSdkVersion) && opts.minSdkVersion > 0
		? opts.minSdkVersion
		: DEFAULT_MIN_SDK;
	// Passwords are passed via environment variables (`env:NAME`), never on the command line,
	// so they cannot leak into the process list / logs or be interpreted by cmd.exe.
	const args = [
		'sign',
		'--v1-signing-enabled', 'true',
		'--v2-signing-enabled', 'true',
		'--min-sdk-version', String(minSdk),
		'--ks', keystorePath,
		'--ks-pass', 'env:AL2_KS_PASS',
		'--out', outApk,
	];
	const env: NodeJS.ProcessEnv = { ...process.env, AL2_KS_PASS: opts.keystorePassword ?? '' };
	delete env['AL2_KEY_PASS'];
	if (opts.keyAlias?.trim()) {
		args.push('--ks-key-alias', opts.keyAlias.trim());
	}
	if (opts.keyPassword !== undefined && opts.keyPassword !== '') {
		args.push('--key-pass', 'env:AL2_KEY_PASS');
		env['AL2_KEY_PASS'] = opts.keyPassword;
	}
	args.push(inApk);

	// Prefer `java -jar <build-tools>/lib/apksigner.jar` (no cmd.exe involved at all).
	const jarPath = path.join(path.dirname(apkSignerPath), 'lib', 'apksigner.jar');
	const javaExe = fsSync.existsSync(jarPath) ? findJavaExecutable() : undefined;

	if (signal?.aborted) {
		throw new Error('构建已取消。');
	}
	await new Promise<void>((resolve, reject) => {
		const isWin = process.platform === 'win32';
		const child = javaExe
			? spawn(javaExe, ['-jar', jarPath, ...args], { env, windowsHide: true })
			: isWin
				// .bat requires cmd.exe; buildCmdLine() throws if any token contains a cmd metacharacter.
				? spawn(getSystem32Exe('cmd.exe'), ['/d', '/s', '/c', buildCmdLine(apkSignerPath, args)], { env, windowsHide: true, windowsVerbatimArguments: true })
				: spawn(apkSignerPath, args, { env, windowsHide: true });
		let stderr = '';
		let stdout = '';
		let done = false;
		const finish = (err?: Error) => {
			if (done) { return; }
			done = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			if (err) { reject(err); } else { resolve(); }
		};
		const kill = () => {
			if (!javaExe && isWin && child.pid) {
				try {
					const killer = spawn(getSystem32Exe('taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
					killer.on('error', () => {
						try { child.kill(); } catch { /* ignore */ }
					});
				} catch { /* fallback below */ }
			}
			try { child.kill(); } catch { /* ignore */ }
		};
		const onAbort = () => {
			kill();
			finish(new Error('构建已取消。'));
		};
		const timer = setTimeout(() => {
			kill();
			finish(new Error(`apksigner 超时 (${APKSIGNER_TIMEOUT_MS / 1000}s) 未完成，已终止。`));
		}, APKSIGNER_TIMEOUT_MS);
		signal?.addEventListener('abort', onAbort, { once: true });
		child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
		child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
		child.on('error', err => finish(err));
		child.on('close', code => {
			if (code === 0) { finish(); }
			else { finish(new Error(`apksigner 签名失败 (exit ${code}): ${(stderr || stdout).trim()}`)); }
		});
	});
}

/**
 * Builds an aligned ZIP from `entries` and signs it to `outApkPath`.
 * - If a JKS/PKCS12 keystore is specified, delegates to Android SDK `apksigner` (v1 + v2).
 * - Otherwise uses the built-in pure Node.js v1 + v2 signer (zero Android SDK dependency): a PEM
 *   certificate/key pair if given, else the per-user debug key.
 */
export async function buildAndSignApk(
	entries: ZipEntryInput[],
	outApkPath: string,
	signing?: ApkSigningOptions,
	options?: BuildAndSignOptions
): Promise<{ signerMode: 'apksigner' | 'builtin-pem' | 'builtin-debug'; bytes: number }> {
	await fs.mkdir(path.dirname(outApkPath), { recursive: true });

	if (signing?.keystorePath?.trim()) {
		const apkSigner = findApkSigner();
		if (!apkSigner) {
			throw new Error('使用自定义 JKS/PKCS12 Keystore 签名需要系统安装 Android SDK build-tools (apksigner，通过 ANDROID_HOME / ANDROID_SDK_ROOT 查找)，或改用 PEM 证书/内置调试签名（无需 SDK）。');
		}
		const unsignedPath = `${outApkPath}.unsigned.tmp`;
		try {
			const aligned = writeAlignedZip(entries);
			await fs.writeFile(unsignedPath, aligned.buffer);
			await runApkSignerCli(apkSigner, unsignedPath, outApkPath, signing, options?.signal);
			const st = await fs.stat(outApkPath);
			return { signerMode: 'apksigner', bytes: st.size };
		} finally {
			await fs.rm(unsignedPath, { force: true }).catch(() => undefined);
		}
	}

	const certPemPath = signing?.certPemPath?.trim();
	const privateKeyPemPath = signing?.privateKeyPemPath?.trim();
	if (Boolean(certPemPath) !== Boolean(privateKeyPemPath)) {
		throw new Error('PEM 签名配置不完整：必须同时指定证书路径 (certPemPath) 和私钥路径 (privateKeyPemPath)。');
	}
	const hasPem = Boolean(certPemPath && privateKeyPemPath);
	if (!hasPem && options?.release) {
		options.onLog?.('[Sign] 警告：当前为 Release 构建，但未配置自定义签名证书（Keystore / PEM），将使用内置调试密钥签名，不建议用于正式发布！');
	}
	const identity = certPemPath && privateKeyPemPath
		? await loadPemIdentity(certPemPath, privateKeyPemPath)
		: await loadOrCreateDebugIdentity(options?.onLog);

	if (options?.signal?.aborted) {
		throw new Error('构建已取消。');
	}
	const withV1 = addV1SignatureEntries(entries, identity);
	const aligned = writeAlignedZip(withV1);
	const signedBuf = insertV2SigningBlock(
		aligned.buffer,
		aligned.centralDirOffset,
		aligned.eocdOffset,
		identity
	);
	await fs.writeFile(outApkPath, signedBuf);
	return { signerMode: hasPem ? 'builtin-pem' : 'builtin-debug', bytes: signedBuf.length };
}
