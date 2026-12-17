/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Zero-dependency Android Binary XML (AXML) patcher for AndroidManifest.xml.
// Preserves resource-map indices (0..resMapCount-1), updates package/authorities/permissions,
// versionCode, versionName, android:label, and com.autolua.project_name.

const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_TYPE = 0x0003;
const RES_XML_RESOURCE_MAP_TYPE = 0x0180;
const RES_XML_START_ELEMENT_TYPE = 0x0102;

const SORTED_FLAG = 1 << 0;
const UTF8_FLAG = 1 << 8;

const TYPE_STRING = 0x03;
const TYPE_INT_DEC = 0x10;

const ATTR_LABEL = 0x01010001;
const ATTR_NAME = 0x01010003;
const ATTR_VALUE = 0x01010024;
const ATTR_VERSION_CODE = 0x0101021b;
const ATTR_VERSION_NAME = 0x0101021c;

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

function readUtf8Length(buf: Buffer, pos: number): { len: number; next: number } {
	const b0 = buf[pos];
	if ((b0 & 0x80) !== 0) {
		const b1 = buf[pos + 1];
		return { len: ((b0 & 0x7f) << 8) | b1, next: pos + 2 };
	}
	return { len: b0, next: pos + 1 };
}

function writeUtf8Length(out: number[], len: number): void {
	if (len >= 0x80) {
		out.push(((len >> 8) & 0x7f) | 0x80);
		out.push(len & 0xff);
	} else {
		out.push(len & 0x7f);
	}
}

function readUtf16Length(buf: Buffer, pos: number): { len: number; next: number } {
	const u0 = buf.readUInt16LE(pos);
	if ((u0 & 0x8000) !== 0) {
		const u1 = buf.readUInt16LE(pos + 2);
		return { len: ((u0 & 0x7fff) << 16) | u1, next: pos + 4 };
	}
	return { len: u0, next: pos + 2 };
}

function writeUtf16Length(chunks: Buffer[], len: number): void {
	if (len >= 0x8000) {
		const b = Buffer.allocUnsafe(4);
		b.writeUInt16LE(((len >> 16) & 0x7fff) | 0x8000, 0);
		b.writeUInt16LE(len & 0xffff, 2);
		chunks.push(b);
	} else {
		const b = Buffer.allocUnsafe(2);
		b.writeUInt16LE(len & 0x7fff, 0);
		chunks.push(b);
	}
}

function parseStringPool(chunk: Buffer): ParsedStringPool {
	const headerSize = chunk.readUInt16LE(2);
	const stringCount = chunk.readUInt32LE(8);
	const styleCount = chunk.readUInt32LE(12);
	const flags = chunk.readUInt32LE(16);
	const stringsStart = chunk.readUInt32LE(20);
	const stylesStart = chunk.readUInt32LE(24);
	const isUtf8 = (flags & UTF8_FLAG) !== 0;

	const strings: string[] = [];
	const offsetsBase = headerSize;
	for (let i = 0; i < stringCount; i++) {
		const relOff = chunk.readUInt32LE(offsetsBase + i * 4);
		let pos = stringsStart + relOff;
		if (isUtf8) {
			const c = readUtf8Length(chunk, pos);
			pos = c.next;
			const b = readUtf8Length(chunk, pos);
			pos = b.next;
			strings.push(chunk.subarray(pos, pos + b.len).toString('utf8'));
		} else {
			const c = readUtf16Length(chunk, pos);
			pos = c.next;
			strings.push(chunk.subarray(pos, pos + c.len * 2).toString('utf16le'));
		}
	}

	const styleOffsetsStart = offsetsBase + stringCount * 4;
	const styleOffsets = styleCount > 0
		? Buffer.from(chunk.subarray(styleOffsetsStart, styleOffsetsStart + styleCount * 4))
		: Buffer.alloc(0);
	const stylesData = styleCount > 0 && stylesStart > 0 && stylesStart < chunk.length
		? Buffer.from(chunk.subarray(stylesStart))
		: Buffer.alloc(0);

	return { flags, strings, styleCount, styleOffsets, stylesData };
}

function serializeStringPool(pool: ParsedStringPool): Buffer {
	const headerSize = 28;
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

export function patchAndroidManifestAxml(raw: Buffer, opts: AxmlPatchOptions): Buffer {
	if (raw.length < 8 || raw.readUInt16LE(0) !== RES_XML_TYPE) {
		throw new Error('AndroidManifest.xml 不是有效的 Android Binary XML (AXML) 格式。');
	}
	const rootHeaderSize = raw.readUInt16LE(2);
	const chunks: Array<{ type: number; buf: Buffer }> = [];
	let offset = rootHeaderSize;
	while (offset + 8 <= raw.length) {
		const type = raw.readUInt16LE(offset);
		const size = raw.readUInt32LE(offset + 4);
		if (size < 8 || offset + size > raw.length) {
			throw new Error(`AXML chunk 损坏 (type=0x${type.toString(16)}, size=${size}, offset=${offset})`);
		}
		chunks.push({ type, buf: Buffer.from(raw.subarray(offset, offset + size)) });
		offset += size;
	}

	const poolIdx = chunks.findIndex(c => c.type === RES_STRING_POOL_TYPE);
	if (poolIdx < 0) {
		throw new Error('AndroidManifest.xml 缺少 StringPool chunk。');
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
		const b = chunk.buf;
		const hdrSize = b.readUInt16LE(2); // usually 16
		const extBase = hdrSize;
		const nameIdx = b.readInt32LE(extBase + 4);
		const attrStart = b.readUInt16LE(extBase + 8);
		const attrSize = b.readUInt16LE(extBase + 10);
		const attrCount = b.readUInt16LE(extBase + 12);
		const elemName = getStr(nameIdx);
		const attrsBase = extBase + attrStart;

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
