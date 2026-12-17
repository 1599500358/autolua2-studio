/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Zero-SDK aligned APK ZIP writer + APK Signature Scheme v1 (JAR) & v2 (APK Sig Block 42) signer,
// with optional delegation to Android SDK `apksigner` when signing with a custom JKS/PKCS12 keystore.

import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fsSync from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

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
	readonly minSdkVersion?: number;
}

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

function alignmentForEntry(name: string, method: 0 | 8): number {
	if (method !== 0) {
		return 1;
	}
	if (name.endsWith('.so')) {
		return 4096;
	}
	return 4;
}

function makeAlignmentExtra(padLen: number): Buffer {
	if (padLen <= 0) {
		return Buffer.alloc(0);
	}
	return Buffer.alloc(padLen, 0);
}

export function writeAlignedZip(entries: readonly ZipEntryInput[]): {
	buffer: Buffer;
	centralDirOffset: number;
	centralDirSize: number;
	eocdOffset: number;
} {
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
		const padLen = align > 1 ? (align - (dataStartNoExtra % align)) % align : 0;
		const extraBuf = makeAlignmentExtra(padLen);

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

interface SigningIdentity {
	readonly privateKey: crypto.KeyObject;
	readonly publicKeyDer: Buffer;
	readonly certDer: Buffer;
	readonly serialDer: Buffer;
	readonly issuerDer: Buffer;
}

function buildSelfSignedIdentity(privateKey: crypto.KeyObject, publicKeyDer: Buffer): SigningIdentity {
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

function readDerElement(buf: Buffer, pos: number): { tag: number; contentStart: number; end: number; raw: Buffer } {
	const tag = buf[pos];
	const lenByte = buf[pos + 1];
	let len = 0;
	let contentStart = pos + 2;
	if ((lenByte & 0x80) === 0) {
		len = lenByte;
	} else {
		const numBytes = lenByte & 0x7f;
		for (let i = 0; i < numBytes; i++) {
			len = (len << 8) | buf[pos + 2 + i];
		}
		contentStart = pos + 2 + numBytes;
	}
	const end = contentStart + len;
	return { tag, contentStart, end, raw: buf.subarray(pos, end) };
}

function extractCertFields(certDer: Buffer): { serialDer: Buffer; issuerDer: Buffer } {
	const outer = readDerElement(certDer, 0);
	const tbs = readDerElement(certDer, outer.contentStart);
	let p = tbs.contentStart;
	let el = readDerElement(certDer, p);
	if (el.tag === 0xa0) {
		p = el.end; // skip optional version
		el = readDerElement(certDer, p);
	}
	const serialDer = Buffer.from(el.raw);
	const sigAlg = readDerElement(certDer, el.end);
	const issuer = readDerElement(certDer, sigAlg.end);
	return { serialDer, issuerDer: Buffer.from(issuer.raw) };
}

function pemToDer(pem: string): Buffer {
	const b64 = pem.replace(/-----BEGIN [^-]+-----/g, '').replace(/-----END [^-]+-----/g, '').replace(/\s+/g, '');
	return Buffer.from(b64, 'base64');
}

async function loadOrCreateDebugIdentity(): Promise<SigningIdentity> {
	const dir = path.join(os.homedir(), '.autolua2-studio');
	const cachePath = path.join(dir, 'debug-signing.json');
	try {
		const parsed = JSON.parse(await fs.readFile(cachePath, 'utf8')) as {
			privateKeyPem?: string;
			certDerBase64?: string;
		};
		if (parsed.privateKeyPem && parsed.certDerBase64) {
			const privateKey = crypto.createPrivateKey(parsed.privateKeyPem);
			const publicKeyDer = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }) as Buffer;
			const certDer = Buffer.from(parsed.certDerBase64, 'base64');
			const { serialDer, issuerDer } = extractCertFields(certDer);
			return { privateKey, publicKeyDer, certDer, serialDer, issuerDer };
		}
	} catch {
		// generate fresh
	}

	const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
	const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
	const identity = buildSelfSignedIdentity(privateKey, publicKeyDer);
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(cachePath, JSON.stringify({
		privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
		certDerBase64: identity.certDer.toString('base64'),
		createdAt: new Date().toISOString(),
	}, null, 2), { encoding: 'utf8', mode: 0o600 });
	return identity;
}

async function loadPemIdentity(certPemPath: string, privateKeyPemPath: string): Promise<SigningIdentity> {
	const certPem = await fs.readFile(certPemPath, 'utf8');
	const keyPem = await fs.readFile(privateKeyPemPath, 'utf8');
	const privateKey = crypto.createPrivateKey(keyPem);
	const publicKeyDer = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }) as Buffer;
	const certDer = pemToDer(certPem);
	const { serialDer, issuerDer } = extractCertFields(certDer);
	return { privateKey, publicKeyDer, certDer, serialDer, issuerDer };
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

function insertV2SigningBlock(zipBuf: Buffer, cdOffset: number, _cdSize: number, eocdOffset: number, id: SigningIdentity): Buffer {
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
	finalEocd.writeUInt32LE(cdOffset + totalBlockSize, 16);

	return Buffer.concat([sec1, sigBlock, sec3, finalEocd]);
}

// ==================== SDK apksigner helper ====================

export function findApkSigner(extraDirs: readonly string[] = []): string | undefined {
	const exe = process.platform === 'win32' ? 'apksigner.bat' : 'apksigner';
	for (const d of extraDirs) {
		const full = path.join(d, exe);
		if (fsSync.existsSync(full)) { return full; }
	}
	const roots: string[] = [];
	if (process.env['ANDROID_HOME']) { roots.push(path.join(process.env['ANDROID_HOME'], 'build-tools')); }
	if (process.env['ANDROID_SDK_ROOT']) { roots.push(path.join(process.env['ANDROID_SDK_ROOT'], 'build-tools')); }
	if (process.platform === 'win32' && process.env['LOCALAPPDATA']) {
		roots.push(path.join(process.env['LOCALAPPDATA'], 'Android', 'Sdk', 'build-tools'));
	} else {
		roots.push(
			path.join(os.homedir(), 'Library', 'Android', 'sdk', 'build-tools'),
			path.join(os.homedir(), 'Android', 'Sdk', 'build-tools')
		);
	}
	for (const bt of roots) {
		try {
			if (!fsSync.existsSync(bt)) { continue; }
			const versions = fsSync.readdirSync(bt, { withFileTypes: true })
				.filter(e => e.isDirectory())
				.map(e => e.name)
				.sort()
				.reverse();
			for (const v of versions) {
				const cand = path.join(bt, v, exe);
				if (fsSync.existsSync(cand)) { return cand; }
			}
		} catch {
			// ignore
		}
	}
	return undefined;
}

async function runApkSignerCli(
	apkSignerPath: string,
	inApk: string,
	outApk: string,
	opts: ApkSigningOptions
): Promise<void> {
	const args = [
		'sign',
		'--v1-signing-enabled', 'true',
		'--v2-signing-enabled', 'true',
		'--min-sdk-version', String(opts.minSdkVersion ?? 22),
		'--ks', opts.keystorePath!,
		'--ks-pass', `pass:${opts.keystorePassword ?? ''}`,
		'--out', outApk,
	];
	if (opts.keyAlias?.trim()) {
		args.push('--ks-key-alias', opts.keyAlias.trim());
	}
	if (opts.keyPassword !== undefined && opts.keyPassword !== '') {
		args.push('--key-pass', `pass:${opts.keyPassword}`);
	}
	args.push(inApk);

	await new Promise<void>((resolve, reject) => {
		const isWin = process.platform === 'win32';
		const child = isWin
			? spawn('cmd.exe', ['/d', '/c', apkSignerPath, ...args], { windowsHide: true })
			: spawn(apkSignerPath, args, { windowsHide: true });
		let stderr = '';
		let stdout = '';
		child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
		child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
		child.on('error', reject);
		child.on('close', code => {
			if (code === 0) { resolve(); }
			else { reject(new Error(`apksigner 签名失败 (exit ${code}): ${(stderr || stdout).trim()}`)); }
		});
	});
}

/**
 * Builds an aligned ZIP from `entries` and signs it to `outApkPath`.
 * - If a JKS/PKCS12 keystore is specified, delegates to Android SDK `apksigner` (v1 + v2).
 * - Otherwise uses the built-in pure Node.js v1 + v2 signer (zero Android SDK dependency).
 */
export async function buildAndSignApk(
	entries: ZipEntryInput[],
	outApkPath: string,
	signing?: ApkSigningOptions
): Promise<{ signerMode: 'apksigner' | 'builtin-pem' | 'builtin-debug'; bytes: number }> {
	await fs.mkdir(path.dirname(outApkPath), { recursive: true });

	if (signing?.keystorePath?.trim()) {
		const apkSigner = findApkSigner([
			path.join(process.cwd(), 'resources', 'autolua2'),
			path.join(path.dirname(process.execPath), 'resources', 'autolua2'),
		]);
		if (!apkSigner) {
			throw new Error('使用自定义 JKS/PKCS12 Keystore 签名需要系统安装 Android SDK build-tools (apksigner)，或改用 PEM 证书/内置调试签名（无需 SDK）。');
		}
		const unsignedPath = `${outApkPath}.unsigned.tmp`;
		try {
			const aligned = writeAlignedZip(entries);
			await fs.writeFile(unsignedPath, aligned.buffer);
			await runApkSignerCli(apkSigner, unsignedPath, outApkPath, signing);
			const st = await fs.stat(outApkPath);
			return { signerMode: 'apksigner', bytes: st.size };
		} finally {
			await fs.rm(unsignedPath, { force: true }).catch(() => undefined);
		}
	}

	const hasPem = Boolean(signing?.certPemPath?.trim() && signing?.privateKeyPemPath?.trim());
	const identity = hasPem
		? await loadPemIdentity(signing!.certPemPath!.trim(), signing!.privateKeyPemPath!.trim())
		: await loadOrCreateDebugIdentity();

	const withV1 = addV1SignatureEntries(entries, identity);
	const aligned = writeAlignedZip(withV1);
	const signedBuf = insertV2SigningBlock(
		aligned.buffer,
		aligned.centralDirOffset,
		aligned.centralDirSize,
		aligned.eocdOffset,
		identity
	);
	await fs.writeFile(outApkPath, signedBuf);
	return { signerMode: hasPem ? 'builtin-pem' : 'builtin-debug', bytes: signedBuf.length };
}
