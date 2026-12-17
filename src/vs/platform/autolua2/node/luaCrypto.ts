/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fsSync from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const MAGIC = Buffer.from('AL2E', 'ascii');
const VERSION = 0x01;
const HEADER_SIZE = 18;
const TAG_SIZE = 8;

const SEED_A = new Uint8Array([
	0x91, 0x3A, 0xF4, 0x18, 0x6C, 0xE2, 0x05, 0x7D,
	0xB8, 0x4E, 0x23, 0xA9, 0x56, 0xCF, 0x80, 0x14,
	0xD7, 0x61, 0x3B, 0xE8, 0x9A, 0x0C, 0x75, 0x42,
	0xF1, 0x2D, 0x86, 0xB3, 0x5F, 0x19, 0xC4, 0x6E,
]);

const SEED_B = new Uint8Array([
	0xD3, 0x76, 0xC6, 0x5D, 0x3E, 0x91, 0x64, 0x12,
	0xFC, 0x2B, 0x48, 0xDE, 0x11, 0x8A, 0xF2, 0x77,
	0x88, 0x33, 0x5E, 0x9C, 0xD5, 0x4F, 0x19, 0x26,
	0xA7, 0x69, 0xD1, 0xE4, 0x30, 0x7C, 0x82, 0x0B,
]);

function rotl32(v: number, c: number): number {
	return ((v << c) | (v >>> (32 - c))) >>> 0;
}

function chacha20Block(key: Uint8Array, counter: number, nonce: Uint8Array): Uint8Array {
	const state = new Uint32Array(16);
	state[0] = 0x61707865;
	state[1] = 0x3320646e;
	state[2] = 0x79622d32;
	state[3] = 0x6b206574;
	const kView = new DataView(key.buffer, key.byteOffset, key.byteLength);
	for (let i = 0; i < 8; i++) {
		state[4 + i] = kView.getUint32(i * 4, true);
	}
	state[12] = counter >>> 0;
	const nView = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
	state[13] = nView.getUint32(0, true);
	state[14] = nView.getUint32(4, true);
	state[15] = nView.getUint32(8, true);

	const w = new Uint32Array(state);
	const qr = (a: number, b: number, c: number, d: number) => {
		w[a] = (w[a] + w[b]) >>> 0; w[d] = rotl32(w[d] ^ w[a], 16);
		w[c] = (w[c] + w[d]) >>> 0; w[b] = rotl32(w[b] ^ w[c], 12);
		w[a] = (w[a] + w[b]) >>> 0; w[d] = rotl32(w[d] ^ w[a], 8);
		w[c] = (w[c] + w[d]) >>> 0; w[b] = rotl32(w[b] ^ w[c], 7);
	};
	for (let i = 0; i < 10; i++) {
		qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
		qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
	}
	const out = new Uint8Array(64);
	const oView = new DataView(out.buffer);
	for (let i = 0; i < 16; i++) {
		oView.setUint32(i * 4, (w[i] + state[i]) >>> 0, true);
	}
	return out;
}

function deriveKey(): Uint8Array {
	const key = new Uint8Array(32);
	for (let i = 0; i < 32; i++) {
		key[i] = SEED_A[i] ^ SEED_B[i];
	}
	return key;
}

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

function computeTag(key: Uint8Array, header: Uint8Array, plain: Uint8Array): Uint8Array {
	let h = FNV_OFFSET;
	for (let i = 0; i < header.length; i++) {
		h = ((h ^ BigInt(header[i])) * FNV_PRIME) & MASK_64;
	}
	for (let i = 0; i < plain.length; i++) {
		h = ((h ^ BigInt(plain[i])) * FNV_PRIME) & MASK_64;
	}
	const block0 = chacha20Block(key, 0, header.subarray(6, 18));
	const tag = new Uint8Array(TAG_SIZE);
	for (let i = 0; i < TAG_SIZE; i++) {
		const hb = Number((h >> BigInt(i * 8)) & 0xffn);
		tag[i] = hb ^ block0[i];
	}
	return tag;
}

export function isEncryptedLua(data: Uint8Array): boolean {
	return data.length >= 5 &&
		data[0] === 0x41 && data[1] === 0x4C && data[2] === 0x32 && data[3] === 0x45 &&
		data[4] === VERSION;
}

/**
 * Encrypts Lua 5.4 source or stripped bytecode into the AL2E v1 envelope matching
 * Android's C++ LuaCrypto.cpp and app/build.gradle.kts encryptAl2Lua.
 */
export function encryptLuaScript(plain: Buffer | Uint8Array, relPath: string, isBytecode: boolean): Buffer {
	const input = plain instanceof Uint8Array ? plain : new Uint8Array(plain);
	const key = deriveKey();
	const nonce = crypto.createHash('sha256')
		.update('AL2E-NONCE:', 'utf8')
		.update(relPath, 'utf8')
		.update(Buffer.from([0]))
		.update(input)
		.digest()
		.subarray(0, 12);

	const out = Buffer.allocUnsafe(HEADER_SIZE + input.length + TAG_SIZE);
	MAGIC.copy(out, 0);
	out[4] = VERSION;
	out[5] = isBytecode ? 0x01 : 0x00;
	nonce.copy(out, 6);

	let offset = 0;
	let counter = 1;
	while (offset < input.length) {
		const block = chacha20Block(key, counter++, nonce);
		const chunk = Math.min(64, input.length - offset);
		for (let i = 0; i < chunk; i++) {
			out[HEADER_SIZE + offset + i] = input[offset + i] ^ block[i];
		}
		offset += chunk;
	}
	const tag = computeTag(key, out.subarray(0, HEADER_SIZE), input);
	out.set(tag, HEADER_SIZE + input.length);
	return out;
}

export function decryptLuaScript(data: Buffer): { plain: Buffer; isBytecode: boolean } {
	if (!isEncryptedLua(data) || data.length < HEADER_SIZE + TAG_SIZE) {
		throw new Error('Invalid AL2E envelope');
	}
	const header = data.subarray(0, HEADER_SIZE);
	const nonce = header.subarray(6, 18);
	const plainLen = data.length - HEADER_SIZE - TAG_SIZE;
	const expectedTag = data.subarray(HEADER_SIZE + plainLen);
	const key = deriveKey();
	const plain = Buffer.allocUnsafe(plainLen);
	let offset = 0;
	let counter = 1;
	while (offset < plainLen) {
		const block = chacha20Block(key, counter++, nonce);
		const chunk = Math.min(64, plainLen - offset);
		for (let i = 0; i < chunk; i++) {
			plain[offset + i] = data[HEADER_SIZE + offset + i] ^ block[i];
		}
		offset += chunk;
	}
	const actualTag = computeTag(key, header, plain);
	if (!crypto.timingSafeEqual(expectedTag, actualTag)) {
		throw new Error('AL2E integrity tag mismatch');
	}
	return { plain, isBytecode: (header[5] & 0x01) !== 0 };
}

export function findLuacBinary(extraDirs: readonly string[] = []): string | undefined {
	const isWin = process.platform === 'win32';
	const names = isWin ? ['luac54.exe', 'luac.exe'] : ['luac5.4', 'luac54', 'luac'];
	const dirs = [
		...extraDirs,
		path.join(process.cwd(), 'resources', 'autolua2'),
		path.join(path.dirname(process.execPath), 'resources', 'autolua2'),
	];
	for (const d of dirs) {
		for (const n of names) {
			const full = path.join(d, n);
			if (fsSync.existsSync(full) && fsSync.statSync(full).isFile()) {
				return full;
			}
		}
	}
	const envPath = process.env['PATH'] || '';
	for (const seg of envPath.split(path.delimiter)) {
		if (!seg.trim()) { continue; }
		for (const n of names) {
			const full = path.join(seg, n);
			if (fsSync.existsSync(full)) {
				return full;
			}
		}
	}
	return undefined;
}

export async function compileLuaToBytecode(luacPath: string, source: Buffer, label: string): Promise<Buffer> {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'al2-luac-'));
	const inFile = path.join(tmpDir, 'in.lua');
	const outFile = path.join(tmpDir, 'out.luac');
	try {
		await fs.writeFile(inFile, source);
		await new Promise<void>((resolve, reject) => {
			const child = spawn(luacPath, ['-s', '-o', outFile, inFile], { windowsHide: true });
			let stderr = '';
			child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
			child.on('error', reject);
			child.on('close', code => {
				if (code === 0) { resolve(); }
				else { reject(new Error(`luac -s 编译失败 (${label}): ${stderr.trim() || `exit ${code}`}`)); }
			});
		});
		return await fs.readFile(outFile);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
	}
}
