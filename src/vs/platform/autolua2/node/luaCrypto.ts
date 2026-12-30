/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// AL2E v1 Lua script obfuscation envelope & luac 5.4 bytecode compiler wrapper.
//
// Threat model (IMPORTANT):
// - AL2E v1 is **obfuscation (混淆)** intended to deter casual inspection of bundled `.lua` scripts
//   inside an APK. It does NOT provide cryptographic confidentiality or tamper-proof authentication.
// - Hardcoded key: `SEED_A ^ SEED_B` is fixed and shared across all APKs so that the Android native
//   runtime (`LuaCrypto.cpp`) and Gradle task (`app/build.gradle.kts`) can decode scripts without
//   external key provisioning. Anyone who inspects the native binary can recover this key.
// - Checksum tag: the trailing 8-byte tag is FNV-1a-64 over `(header || plain)` XORed with ChaCha20
//   block 0. It detects accidental corruption, NOT adversarial tampering (it is forgeable once the
//   key is known or under chosen/known-plaintext edits). If tamper resistance is required, sign the
//   payload with an asymmetric signature scheme such as Ed25519 instead of relying on AL2E.
// - Deterministic nonce: the 12-byte nonce is `SHA-256("AL2E-NONCE:" || relPath || 0x00 || plain)[0..12]`
//   for reproducible builds; identical `(relPath, plain)` inputs produce identical output bytes.
// - Binary wire format (`AL2E` + version 0x01 + flags + 12-byte nonce + ChaCha20 XOR stream + 8-byte
//   tag) MUST remain unchanged to stay compatible with native `LuaCrypto.cpp`.

import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fsSync from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { getBundledResourceDirs } from './toolPaths.js';

const MAGIC = Buffer.from('AL2E', 'ascii');
const VERSION = 0x01;
const HEADER_SIZE = 18;
const TAG_SIZE = 8;

/** Default per-file timeout for `luac -s` compilation (60 seconds). */
export const DEFAULT_LUAC_TIMEOUT_MS = 60_000;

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

function deriveObfuscationKey(): Uint8Array {
	const key = new Uint8Array(32);
	for (let i = 0; i < 32; i++) {
		key[i] = SEED_A[i] ^ SEED_B[i];
	}
	return key;
}

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

function computeChecksumTag(key: Uint8Array, header: Uint8Array, plain: Uint8Array): Uint8Array {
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

/** Returns true if `data` starts with the AL2E v1 obfuscation envelope magic + version. */
export function isObfuscatedLua(data: Uint8Array): boolean {
	return data.length >= 5 &&
		data[0] === 0x41 && data[1] === 0x4C && data[2] === 0x32 && data[3] === 0x45 &&
		data[4] === VERSION;
}

/**
 * Obfuscates Lua 5.4 source or stripped bytecode into the AL2E v1 binary envelope matching
 * Android's native `LuaCrypto.cpp` and `app/build.gradle.kts`.
 *
 * Note: this is obfuscation (shared hardcoded key, deterministic nonce, FNV-1a-64 checksum tag),
 * not cryptographic encryption. See the file header for threat model details.
 */
export function obfuscateLuaScript(plain: Buffer | Uint8Array, relPath: string, isBytecode: boolean): Buffer {
	const input = plain instanceof Uint8Array ? plain : new Uint8Array(plain);
	const key = deriveObfuscationKey();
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
	const tag = computeChecksumTag(key, out.subarray(0, HEADER_SIZE), input);
	out.set(tag, HEADER_SIZE + input.length);
	return out;
}

/** Unwraps an AL2E v1 obfuscation envelope and verifies its FNV-1a-64 checksum tag. */
export function deobfuscateLuaScript(data: Buffer): { plain: Buffer; isBytecode: boolean } {
	if (!isObfuscatedLua(data) || data.length < HEADER_SIZE + TAG_SIZE) {
		throw new Error('无效的 AL2E 混淆封装格式 (Invalid AL2E obfuscation envelope)');
	}
	const header = data.subarray(0, HEADER_SIZE);
	const nonce = header.subarray(6, 18);
	const plainLen = data.length - HEADER_SIZE - TAG_SIZE;
	const expectedTag = data.subarray(HEADER_SIZE + plainLen);
	const key = deriveObfuscationKey();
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
	const actualTag = computeChecksumTag(key, header, plain);
	if (!crypto.timingSafeEqual(expectedTag, actualTag)) {
		throw new Error('AL2E 混淆校验标签不匹配 (AL2E checksum tag mismatch)');
	}
	return { plain, isBytecode: (header[5] & 0x01) !== 0 };
}

/** @deprecated Renamed to {@link isObfuscatedLua} to reflect the obfuscation threat model. */
export const isEncryptedLua = isObfuscatedLua;
/** @deprecated Renamed to {@link obfuscateLuaScript} to reflect the obfuscation threat model. */
export const encryptLuaScript = obfuscateLuaScript;
/** @deprecated Renamed to {@link deobfuscateLuaScript} to reflect the obfuscation threat model. */
export const decryptLuaScript = deobfuscateLuaScript;

/**
 * Locates the bundled Lua 5.4 compiler (`resources/autolua2/luac.exe` on Windows, or
 * `luac5.4`/`luac54`/`luac` on POSIX) using trusted installation directories from
 * {@link getBundledResourceDirs}.
 *
 * Deliberately does NOT search `process.cwd()`, `PATH`, or untrusted sibling `tools/` folders.
 * Callers passing `extraDirs` must supply only trusted absolute installation directories.
 */
export function findLuacBinary(extraDirs: readonly string[] = []): string | undefined {
	const isWin = process.platform === 'win32';
	const names = isWin ? ['luac54.exe', 'luac.exe'] : ['luac5.4', 'luac54', 'luac'];
	const dirs = new Set<string>(getBundledResourceDirs());
	for (const d of extraDirs) {
		if (d && path.isAbsolute(d)) {
			dirs.add(d);
		}
	}
	for (const d of dirs) {
		for (const n of names) {
			const full = path.join(d, n);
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

export interface CompileLuaOptions {
	readonly signal?: AbortSignal;
	/** Per-file spawn timeout in milliseconds; defaults to {@link DEFAULT_LUAC_TIMEOUT_MS}. */
	readonly timeoutMs?: number;
}

export async function compileLuaToBytecode(
	luacPath: string,
	source: Buffer,
	label: string,
	options?: CompileLuaOptions
): Promise<Buffer> {
	const signal = options?.signal;
	if (signal?.aborted) {
		throw new Error('构建已取消。');
	}
	const timeoutMs = typeof options?.timeoutMs === 'number' && options.timeoutMs > 0
		? options.timeoutMs
		: DEFAULT_LUAC_TIMEOUT_MS;

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'al2-luac-'));
	const inFile = path.join(tmpDir, 'in.lua');
	const outFile = path.join(tmpDir, 'out.luac');
	try {
		await fs.writeFile(inFile, source);
		if (signal?.aborted) {
			throw new Error('构建已取消。');
		}
		await new Promise<void>((resolve, reject) => {
			const child = spawn(luacPath, ['-s', '-o', outFile, inFile], { windowsHide: true, shell: false });
			let stderr = '';
			let settled = false;

			const finish = (err?: Error) => {
				if (settled) {
					return;
				}
				settled = true;
				clearTimeout(timer);
				signal?.removeEventListener('abort', onAbort);
				if (err) {
					reject(err);
				} else {
					resolve();
				}
			};
			const killChild = () => {
				try {
					child.kill('SIGTERM');
				} catch {
					// ignore
				}
			};
			const onAbort = () => {
				killChild();
				finish(new Error('构建已取消。'));
			};
			const timer = setTimeout(() => {
				killChild();
				finish(new Error(`luac -s 编译超时 (${Math.round(timeoutMs / 1000)}s): ${label}`));
			}, timeoutMs);

			signal?.addEventListener('abort', onAbort, { once: true });
			child.stderr.on('data', (c: Buffer) => {
				if (stderr.length < 65536) {
					stderr += c.toString('utf8');
				}
			});
			child.on('error', err => finish(new Error(`启动 luac 失败 (${label}): ${err.message}`)));
			child.on('close', code => {
				if (code === 0) {
					finish();
				} else {
					finish(new Error(`luac -s 编译失败 (${label}): ${stderr.trim() || `exit ${code}`}`));
				}
			});
		});
		if (signal?.aborted) {
			throw new Error('构建已取消。');
		}
		return await fs.readFile(outFile);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
	}
}
