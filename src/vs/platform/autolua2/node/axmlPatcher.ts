/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Zero-dependency Android Binary XML (AXML) patcher for AndroidManifest.xml.
// Preserves resource-map indices (0..resMapCount-1), updates package/authorities/permissions,
// versionCode, versionName, android:label, and com.autolua.project_name.
//
// All offsets/sizes read from the (untrusted) input are bounds-checked; malformed input raises an
// `AxmlFormatError` with a descriptive message instead of a raw RangeError or silent corruption.

const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_TYPE = 0x0003;
const RES_XML_RESOURCE_MAP_TYPE = 0x0180;
const RES_XML_START_ELEMENT_TYPE = 0x0102;

const SORTED_FLAG = 1 << 0;
const UTF8_FLAG = 1 << 8;

const TYPE_STRING = 0x03;
const TYPE_INT_DEC = 0x10;
const TYPE_INT_HEX = 0x11;

const ATTR_LABEL = 0x01010001;
const ATTR_NAME = 0x01010003;
const ATTR_VALUE = 0x01010024;
const ATTR_MIN_SDK_VERSION = 0x0101020c;
const ATTR_VERSION_CODE = 0x0101021b;
const ATTR_VERSION_NAME = 0x0101021c;

const CHUNK_HEADER_SIZE = 8;
const STRING_POOL_HEADER_SIZE = 28;
/** ResXMLTree_node (16 bytes incl. chunk header). */
const XML_NODE_HEADER_SIZE = 16;
/** ResXMLTree_attrExt: ns(4) name(4) attributeStart(2) attributeSize(2) attributeCount(2) idIndex(2) classIndex(2) styleIndex(2). */
const XML_ATTR_EXT_SIZE = 20;
/** ResXMLTree_attribute: ns(4) name(4) rawValue(4) Res_value(8). */
const XML_ATTRIBUTE_MIN_SIZE = 20;
/** Largest length representable by the single-unit / two-byte length prefixes we emit. */
const MAX_POOL_STRING_LENGTH = 0x7fff;

export class AxmlFormatError extends Error {
	constructor(message: string) {
		super(`AndroidManifest.xml (AXML) 格式错误: ${message}`);
		this.name = 'AxmlFormatError';
	}
}

export interface AxmlPatchOptions {
	placeholderPackage: string;
	placeholderAppName: string;
	placeholderProjectName: string;
	newPackage: string;
	newAppName: string;
	newProjectName: string;
	newVersionName: string;
	newVersionCode: number;
}

interface ParsedStringPool {
	flags: number;
	strings: string[];
	styleCount: number;
	styleOffsets: Buffer;
	stylesData: Buffer;
}

function ensureRange(buf: Buffer, pos: number, len: number, what: string): void {
	if (!Number.isInteger(pos) || !Number.isInteger(len) || pos < 0 || len < 0 || pos + len > buf.length) {
		throw new AxmlFormatError(`${what} 越界 (offset=${pos}, length=${len}, bufferSize=${buf.length})`);
	}
}

function readUtf8Length(buf: Buffer, pos: number): { len: number; next: number } {
	ensureRange(buf, pos, 1, 'UTF-8 长度前缀');
	const b0 = buf[pos];
	if ((b0 & 0x80) !== 0) {
		ensureRange(buf, pos, 2, 'UTF-8 长度前缀');
		const b1 = buf[pos + 1];
		return { len: ((b0 & 0x7f) << 8) | b1, next: pos + 2 };
	}
	return { len: b0, next: pos + 1 };
}

function writeUtf8Length(out: number[], len: number): void {
	if (len > MAX_POOL_STRING_LENGTH) {
		throw new AxmlFormatError(`字符串过长 (${len} > ${MAX_POOL_STRING_LENGTH})，无法写入 UTF-8 字符串池`);
	}
	if (len >= 0x80) {
		out.push(((len >> 8) & 0x7f) | 0x80);
		out.push(len & 0xff);
	} else {
		out.push(len & 0x7f);
	}
}

function readUtf16Length(buf: Buffer, pos: number): { len: number; next: number } {
	ensureRange(buf, pos, 2, 'UTF-16 长度前缀');
	const u0 = buf.readUInt16LE(pos);
	if ((u0 & 0x8000) !== 0) {
		ensureRange(buf, pos, 4, 'UTF-16 长度前缀');
		const u1 = buf.readUInt16LE(pos + 2);
		return { len: ((u0 & 0x7fff) << 16) | u1, next: pos + 4 };
	}
	return { len: u0, next: pos + 2 };
}

function writeUtf16Length(chunks: Buffer[], len: number): void {
	if (len > MAX_POOL_STRING_LENGTH) {
		throw new AxmlFormatError(`字符串过长 (${len} > ${MAX_POOL_STRING_LENGTH})，无法写入 UTF-16 字符串池`);
	}
	const b = Buffer.allocUnsafe(2);
	b.writeUInt16LE(len, 0);
	chunks.push(b);
}

function parseStringPool(chunk: Buffer): ParsedStringPool {
	ensureRange(chunk, 0, STRING_POOL_HEADER_SIZE, 'StringPool 头');
	const headerSize = chunk.readUInt16LE(2);
	if (headerSize < STRING_POOL_HEADER_SIZE || headerSize > chunk.length) {
		throw new AxmlFormatError(`StringPool headerSize 无效 (${headerSize})`);
	}
	const stringCount = chunk.readUInt32LE(8);
	const styleCount = chunk.readUInt32LE(12);
	const flags = chunk.readUInt32LE(16);
	const stringsStart = chunk.readUInt32LE(20);
	const stylesStart = chunk.readUInt32LE(24);
	const isUtf8 = (flags & UTF8_FLAG) !== 0;

	const offsetsBase = headerSize;
	ensureRange(chunk, offsetsBase, (stringCount + styleCount) * 4, 'StringPool 偏移表');
	if (stringCount > 0 && (stringsStart < offsetsBase + (stringCount + styleCount) * 4 || stringsStart > chunk.length)) {
		throw new AxmlFormatError(`StringPool stringsStart 无效 (${stringsStart})`);
	}

	const strings: string[] = [];
	for (let i = 0; i < stringCount; i++) {
		const relOff = chunk.readUInt32LE(offsetsBase + i * 4);
		let pos = stringsStart + relOff;
		if (isUtf8) {
			const c = readUtf8Length(chunk, pos);
			pos = c.next;
			const b = readUtf8Length(chunk, pos);
			pos = b.next;
			ensureRange(chunk, pos, b.len, `UTF-8 字符串 #${i}`);
			strings.push(chunk.subarray(pos, pos + b.len).toString('utf8'));
		} else {
			const c = readUtf16Length(chunk, pos);
			pos = c.next;
			ensureRange(chunk, pos, c.len * 2, `UTF-16 字符串 #${i}`);
			strings.push(chunk.subarray(pos, pos + c.len * 2).toString('utf16le'));
		}
	}

	const styleOffsetsStart = offsetsBase + stringCount * 4;
	const styleOffsets = styleCount > 0
		? Buffer.from(chunk.subarray(styleOffsetsStart, styleOffsetsStart + styleCount * 4))
		: Buffer.alloc(0);
	if (styleCount > 0 && stylesStart > 0 && stylesStart > chunk.length) {
		throw new AxmlFormatError(`StringPool stylesStart 无效 (${stylesStart})`);
	}
	const stylesData = styleCount > 0 && stylesStart > 0 && stylesStart < chunk.length
		? Buffer.from(chunk.subarray(stylesStart))
		: Buffer.alloc(0);

	return { flags, strings, styleCount, styleOffsets, stylesData };
}

function serializeStringPool(pool: ParsedStringPool): Buffer {
	const headerSize = STRING_POOL_HEADER_SIZE;
	const stringCount = pool.strings.length;
	const isUtf8 = (pool.flags & UTF8_FLAG) !== 0;
	// Clear SORTED_FLAG because patching strings may alter sort order.
	const flags = (pool.flags & ~SORTED_FLAG) >>> 0;

	const offsets = Buffer.allocUnsafe(stringCount * 4);
	const encodedParts: Buffer[] = [];
	let curOff = 0;

	for (let i = 0; i < stringCount; i++) {
		offsets.writeUInt32LE(curOff, i * 4);
		const str = pool.strings[i];
		if (isUtf8) {
			const utf8Bytes = Buffer.from(str, 'utf8');
			const lenPrefix: number[] = [];
			writeUtf8Length(lenPrefix, str.length);
			writeUtf8Length(lenPrefix, utf8Bytes.length);
			const prefixBuf = Buffer.from(lenPrefix);
			const term = Buffer.from([0x00]);
			encodedParts.push(prefixBuf, utf8Bytes, term);
			curOff += prefixBuf.length + utf8Bytes.length + 1;
		} else {
			const utf16Bytes = Buffer.from(str, 'utf16le');
			const lenParts: Buffer[] = [];
			writeUtf16Length(lenParts, utf16Bytes.length / 2);
			const term = Buffer.from([0x00, 0x00]);
			for (const lp of lenParts) {
				encodedParts.push(lp);
				curOff += lp.length;
			}
			encodedParts.push(utf16Bytes, term);
			curOff += utf16Bytes.length + 2;
		}
	}

	// Pad string data to 4-byte boundary.
	const strPadLen = (4 - (curOff % 4)) % 4;
	const strPad = strPadLen > 0 ? Buffer.alloc(strPadLen) : Buffer.alloc(0);
	const stringsStart = headerSize + offsets.length + pool.styleOffsets.length;
	const hasStyles = pool.styleCount > 0 && pool.stylesData.length > 0;
	const stylesStart = hasStyles ? stringsStart + curOff + strPadLen : 0;
	const stylesPadLen = hasStyles ? (4 - (pool.stylesData.length % 4)) % 4 : 0;
	const stylesPad = stylesPadLen > 0 ? Buffer.alloc(stylesPadLen) : Buffer.alloc(0);
	const totalSize = stringsStart + curOff + strPadLen + (hasStyles ? pool.stylesData.length + stylesPadLen : 0);

	const header = Buffer.allocUnsafe(headerSize);
	header.writeUInt16LE(RES_STRING_POOL_TYPE, 0);
	header.writeUInt16LE(headerSize, 2);
	header.writeUInt32LE(totalSize, 4);
	header.writeUInt32LE(stringCount, 8);
	header.writeUInt32LE(pool.styleCount, 12);
	header.writeUInt32LE(flags, 16);
	header.writeUInt32LE(stringsStart, 20);
	header.writeUInt32LE(stylesStart, 24);

	return Buffer.concat([
		header,
		offsets,
		pool.styleOffsets,
		...encodedParts,
		strPad,
		...(hasStyles ? [pool.stylesData, stylesPad] : []),
	], totalSize);
}

interface ParsedAxml {
	readonly rootHeaderSize: number;
	readonly chunks: Array<{ type: number; buf: Buffer }>;
	readonly poolIdx: number;
	readonly pool: ParsedStringPool;
	readonly resIds: number[];
}

function parseAxml(raw: Buffer): ParsedAxml {
	if (raw.length < CHUNK_HEADER_SIZE || raw.readUInt16LE(0) !== RES_XML_TYPE) {
		throw new AxmlFormatError('不是有效的 Android Binary XML (AXML) 文件');
	}
	const rootHeaderSize = raw.readUInt16LE(2);
	if (rootHeaderSize < CHUNK_HEADER_SIZE || rootHeaderSize > raw.length) {
		throw new AxmlFormatError(`根 headerSize 无效 (${rootHeaderSize})`);
	}
	const declaredTotal = raw.readUInt32LE(4);
	if (declaredTotal < rootHeaderSize || declaredTotal > raw.length) {
		throw new AxmlFormatError(`根 chunk size 无效 (${declaredTotal}, 实际 ${raw.length})`);
	}
	const chunks: Array<{ type: number; buf: Buffer }> = [];
	let offset = rootHeaderSize;
	while (offset + CHUNK_HEADER_SIZE <= declaredTotal) {
		const type = raw.readUInt16LE(offset);
		const headerSize = raw.readUInt16LE(offset + 2);
		const size = raw.readUInt32LE(offset + 4);
		if (size < CHUNK_HEADER_SIZE || offset + size > declaredTotal) {
			throw new AxmlFormatError(`chunk 损坏 (type=0x${type.toString(16)}, size=${size}, offset=${offset})`);
		}
		if (headerSize < CHUNK_HEADER_SIZE || headerSize > size) {
			throw new AxmlFormatError(`chunk headerSize 无效 (type=0x${type.toString(16)}, headerSize=${headerSize}, size=${size}, offset=${offset})`);
		}
		chunks.push({ type, buf: Buffer.from(raw.subarray(offset, offset + size)) });
		offset += size;
	}

	const poolIdx = chunks.findIndex(c => c.type === RES_STRING_POOL_TYPE);
	if (poolIdx < 0) {
		throw new AxmlFormatError('缺少 StringPool chunk');
	}
	const pool = parseStringPool(chunks[poolIdx].buf);

	// Read RES_XML_RESOURCE_MAP_TYPE (indices 0..resIds.length-1 are attribute resource names).
	const resIds: number[] = [];
	const resMapChunk = chunks.find(c => c.type === RES_XML_RESOURCE_MAP_TYPE);
	if (resMapChunk) {
		const hdr = resMapChunk.buf.readUInt16LE(2);
		for (let p = hdr; p + 4 <= resMapChunk.buf.length; p += 4) {
			resIds.push(resMapChunk.buf.readUInt32LE(p));
		}
	}
	return { rootHeaderSize, chunks, poolIdx, pool, resIds };
}

interface StartElementView {
	readonly buf: Buffer;
	readonly nameIdx: number;
	readonly attrsBase: number;
	readonly attrSize: number;
	readonly attrCount: number;
}

/** Validates a RES_XML_START_ELEMENT chunk's attribute layout and returns a view onto it. */
function viewStartElement(b: Buffer): StartElementView {
	const hdrSize = b.readUInt16LE(2); // usually 16
	if (hdrSize < XML_NODE_HEADER_SIZE) {
		throw new AxmlFormatError(`StartElement headerSize 过小 (${hdrSize})`);
	}
	const extBase = hdrSize;
	ensureRange(b, extBase, XML_ATTR_EXT_SIZE, 'StartElement attrExt');
	const nameIdx = b.readInt32LE(extBase + 4);
	const attrStart = b.readUInt16LE(extBase + 8);
	const attrSize = b.readUInt16LE(extBase + 10);
	const attrCount = b.readUInt16LE(extBase + 12);
	if (attrCount > 0 && attrSize < XML_ATTRIBUTE_MIN_SIZE) {
		throw new AxmlFormatError(`StartElement attributeSize 过小 (${attrSize} < ${XML_ATTRIBUTE_MIN_SIZE})`);
	}
	if (attrStart < XML_ATTR_EXT_SIZE && attrCount > 0) {
		throw new AxmlFormatError(`StartElement attributeStart 无效 (${attrStart})`);
	}
	const attrsBase = extBase + attrStart;
	ensureRange(b, attrsBase, attrCount * attrSize, 'StartElement 属性数组');
	return { buf: b, nameIdx, attrsBase, attrSize, attrCount };
}

/**
 * Reads `<uses-sdk android:minSdkVersion>` from a binary AndroidManifest.xml.
 * Returns undefined when absent or not an integer literal (e.g. a codename string).
 */
export function readAxmlMinSdkVersion(raw: Buffer): number | undefined {
	const { chunks, pool, resIds } = parseAxml(raw);
	for (const chunk of chunks) {
		if (chunk.type !== RES_XML_START_ELEMENT_TYPE) {
			continue;
		}
		const el = viewStartElement(chunk.buf);
		if (pool.strings[el.nameIdx] !== 'uses-sdk') {
			continue;
		}
		for (let a = 0; a < el.attrCount; a++) {
			const aOff = el.attrsBase + a * el.attrSize;
			const aNameIdx = el.buf.readInt32LE(aOff + 4);
			const aResId = aNameIdx >= 0 && aNameIdx < resIds.length ? resIds[aNameIdx] : 0;
			if (aResId !== ATTR_MIN_SDK_VERSION) {
				continue;
			}
			const dataType = el.buf.readUInt8(aOff + 15);
			if (dataType === TYPE_INT_DEC || dataType === TYPE_INT_HEX) {
				const v = el.buf.readInt32LE(aOff + 16);
				return v > 0 ? v : undefined;
			}
			return undefined;
		}
	}
	return undefined;
}

export function patchAndroidManifestAxml(raw: Buffer, opts: AxmlPatchOptions): Buffer {
	const { rootHeaderSize, chunks, poolIdx, pool, resIds } = parseAxml(raw);

	const getStr = (idx: number): string => (idx >= 0 && idx < pool.strings.length ? pool.strings[idx] : '');
	const ensureString = (value: string): number => {
		for (let i = resIds.length; i < pool.strings.length; i++) {
			if (pool.strings[i] === value) {
				return i;
			}
		}
		pool.strings.push(value);
		return pool.strings.length - 1;
	};

	// The template is built with applicationId == placeholderPackage (`com.autolua.template.standalone`),
	// so AGP/aapt2 expand `${applicationId}` placeholders into strings such as
	// `com.autolua.template.standalone.androidx-startup` (provider authority),
	// `com.autolua.template.standalone.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` (permission) and
	// `com.autolua.template.standalone.MainService`. Rewriting the `<placeholder>.` prefix to the new
	// package is intended: it keeps authorities/permissions unique per app. Component class names live
	// in the code namespace (`com.autolua.autolua2.*`, `com.autolua.engine.*`) and are not affected.
	// Strings 0..resIds.length-1 are attribute names bound to the resource map and are never touched.
	const placeholderPkgPrefix = `${opts.placeholderPackage}.`;
	for (let i = resIds.length; i < pool.strings.length; i++) {
		const s = pool.strings[i];
		if (s === opts.placeholderPackage) {
			pool.strings[i] = opts.newPackage;
		} else if (s.startsWith(placeholderPkgPrefix)) {
			pool.strings[i] = opts.newPackage + s.slice(opts.placeholderPackage.length);
		} else if (opts.placeholderAppName && s === opts.placeholderAppName) {
			pool.strings[i] = opts.newAppName;
		} else if (opts.placeholderProjectName && s === opts.placeholderProjectName) {
			pool.strings[i] = opts.newProjectName;
		}
	}

	const pkgStrIdx = ensureString(opts.newPackage);
	const appNameStrIdx = ensureString(opts.newAppName);
	const projNameStrIdx = ensureString(opts.newProjectName);
	const verNameStrIdx = ensureString(opts.newVersionName);
	const versionCode = Math.max(1, Math.trunc(opts.newVersionCode)) >>> 0;

	// Patch explicit attribute values on start elements (handles @string references on label, etc.).
	for (const chunk of chunks) {
		if (chunk.type !== RES_XML_START_ELEMENT_TYPE) {
			continue;
		}
		const { buf: b, nameIdx, attrsBase, attrSize, attrCount } = viewStartElement(chunk.buf);
		const elemName = getStr(nameIdx);

		let isProjectNameMeta = false;
		let isAutoLuaA11yService = false;
		if (elemName === 'meta-data' || elemName === 'service') {
			for (let a = 0; a < attrCount; a++) {
				const aOff = attrsBase + a * attrSize;
				const aNameIdx = b.readInt32LE(aOff + 4);
				const aResId = aNameIdx >= 0 && aNameIdx < resIds.length ? resIds[aNameIdx] : 0;
				if (aResId === ATTR_NAME) {
					const rawValIdx = b.readInt32LE(aOff + 8);
					const valStr = getStr(rawValIdx);
					if (elemName === 'meta-data' && valStr === 'com.autolua.project_name') {
						isProjectNameMeta = true;
					} else if (elemName === 'service' && valStr.endsWith('AutoLuaAccessibilityService')) {
						isAutoLuaA11yService = true;
					}
				}
			}
		}

		for (let a = 0; a < attrCount; a++) {
			const aOff = attrsBase + a * attrSize;
			const aNsIdx = b.readInt32LE(aOff);
			const aNameIdx = b.readInt32LE(aOff + 4);
			const aName = getStr(aNameIdx);
			const aResId = aNameIdx >= 0 && aNameIdx < resIds.length ? resIds[aNameIdx] : 0;

			const setStringAttr = (strIdx: number) => {
				b.writeInt32LE(strIdx, aOff + 8); // rawValue
				b.writeUInt16LE(8, aOff + 12); // Res_value.size
				b.writeUInt8(0, aOff + 14); // Res_value.res0
				b.writeUInt8(TYPE_STRING, aOff + 15); // Res_value.dataType
				b.writeInt32LE(strIdx, aOff + 16); // Res_value.data
			};

			if (elemName === 'manifest') {
				if (aResId === ATTR_VERSION_CODE || aName === 'versionCode') {
					b.writeInt32LE(-1, aOff + 8);
					b.writeUInt16LE(8, aOff + 12);
					b.writeUInt8(0, aOff + 14);
					b.writeUInt8(TYPE_INT_DEC, aOff + 15);
					b.writeUInt32LE(versionCode, aOff + 16);
				} else if (aResId === ATTR_VERSION_NAME || aName === 'versionName') {
					setStringAttr(verNameStrIdx);
				} else if (aNsIdx === -1 && aName === 'package') {
					setStringAttr(pkgStrIdx);
				}
			} else if (elemName === 'application' && aResId === ATTR_LABEL) {
				setStringAttr(appNameStrIdx);
			} else if (isAutoLuaA11yService && aResId === ATTR_LABEL) {
				setStringAttr(appNameStrIdx);
			} else if (isProjectNameMeta && aResId === ATTR_VALUE) {
				setStringAttr(projNameStrIdx);
			}
		}
	}

	chunks[poolIdx].buf = serializeStringPool(pool);

	const bodySize = chunks.reduce((sum, c) => sum + c.buf.length, 0);
	const totalSize = rootHeaderSize + bodySize;
	const rootHeader = Buffer.from(raw.subarray(0, rootHeaderSize));
	rootHeader.writeUInt32LE(totalSize, 4);

	return Buffer.concat([rootHeader, ...chunks.map(c => c.buf)], totalSize);
}
