/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import {
	DEFAULT_EXCLUDE_PATTERNS,
	MANDATORY_EXCLUDE_PATTERNS,
	mergeExcludePatterns,
} from '../../common/autolua2.js';
import { luaQuote } from '../../common/luaString.js';
import {
	IntegrityError,
	detectImageFormat,
	resolveBrandAsset,
	verifyFileIntegrity,
	verifyFileIntegritySync,
} from '../../node/apkRepackager.js';
import {
	buildSelfSignedIdentity,
	extractCertFields,
	firstPemCertificate,
	identityFromCertAndKey,
	readDerElement,
	writeAlignedZip,
} from '../../node/apkSigner.js';
import {
	AxmlFormatError,
	patchAndroidManifestAxml,
	readAxmlMinSdkVersion,
} from '../../node/axmlPatcher.js';
import {
	buildGradleProperties,
	describeGradleInvocation,
	validateStructuredBuildFields,
} from '../../node/gradleRunner.js';
import {
	compileLuaToBytecode,
	deobfuscateLuaScript,
	isObfuscatedLua,
	obfuscateLuaScript,
} from '../../node/luaCrypto.js';
import {
	assertValidPackageName,
	isPathInside,
	resolveInside,
	sanitizePathSegment,
	shQuote,
} from '../../node/shellUtil.js';
import {
	assertCmdSafeArg,
	buildCmdLine,
	isCmdSafeArg,
} from '../../node/toolPaths.js';
import { collectProjectFiles } from '../../node/zip.js';

// ==================== Synthetic AXML builder for round-trip tests ====================

function buildMinimalAxml(utf8Pool: boolean): Buffer {
	const RES_STRING_POOL_TYPE = 0x0001;
	const RES_XML_TYPE = 0x0003;
	const RES_XML_RESOURCE_MAP_TYPE = 0x0180;
	const RES_XML_START_ELEMENT_TYPE = 0x0102;
	const UTF8_FLAG = 1 << 8;

	// Indices 0..5 correspond 1:1 to RES_XML_RESOURCE_MAP_TYPE attribute IDs.
	const resIds = [
		0x01010001, // 0: label
		0x01010003, // 1: name
		0x01010024, // 2: value
		0x0101020c, // 3: minSdkVersion
		0x0101021b, // 4: versionCode
		0x0101021c, // 5: versionName
	];
	const strings = [
		'label',                              // 0
		'name',                               // 1
		'value',                              // 2
		'minSdkVersion',                      // 3
		'versionCode',                        // 4
		'versionName',                        // 5
		'package',                            // 6
		'manifest',                           // 7
		'uses-sdk',                           // 8
		'application',                        // 9
		'meta-data',                          // 10
		'com.autolua.template.standalone',    // 11
		'com.autolua.template.standalone.androidx-startup', // 12
		'AutoLuaTemplate',                    // 13
		'autolua_template',                   // 14
		'1.0.0',                              // 15
		'com.autolua.project_name',           // 16
	];

	// Encode StringPool chunk
	const offsets = Buffer.allocUnsafe(strings.length * 4);
	const strParts: Buffer[] = [];
	let curOff = 0;
	for (let i = 0; i < strings.length; i++) {
		offsets.writeUInt32LE(curOff, i * 4);
		const s = strings[i];
		if (utf8Pool) {
			const b = Buffer.from(s, 'utf8');
			const hdr = Buffer.from([s.length, b.length]);
			const term = Buffer.from([0x00]);
			strParts.push(hdr, b, term);
			curOff += hdr.length + b.length + 1;
		} else {
			const b = Buffer.from(s, 'utf16le');
			const hdr = Buffer.allocUnsafe(2);
			hdr.writeUInt16LE(b.length / 2, 0);
			const term = Buffer.from([0x00, 0x00]);
			strParts.push(hdr, b, term);
			curOff += 2 + b.length + 2;
		}
	}
	const padLen = (4 - (curOff % 4)) % 4;
	const pad = Buffer.alloc(padLen);
	const spHeaderSize = 28;
	const stringsStart = spHeaderSize + offsets.length;
	const spTotalSize = stringsStart + curOff + padLen;
	const spHeader = Buffer.allocUnsafe(spHeaderSize);
	spHeader.writeUInt16LE(RES_STRING_POOL_TYPE, 0);
	spHeader.writeUInt16LE(spHeaderSize, 2);
	spHeader.writeUInt32LE(spTotalSize, 4);
	spHeader.writeUInt32LE(strings.length, 8);
	spHeader.writeUInt32LE(0, 12); // styleCount
	spHeader.writeUInt32LE(utf8Pool ? UTF8_FLAG : 0, 16);
	spHeader.writeUInt32LE(stringsStart, 20);
	spHeader.writeUInt32LE(0, 24); // stylesStart
	const stringPoolChunk = Buffer.concat([spHeader, offsets, ...strParts, pad], spTotalSize);

	// Encode ResourceMap chunk
	const resMapSize = 8 + resIds.length * 4;
	const resMapChunk = Buffer.allocUnsafe(resMapSize);
	resMapChunk.writeUInt16LE(RES_XML_RESOURCE_MAP_TYPE, 0);
	resMapChunk.writeUInt16LE(8, 2);
	resMapChunk.writeUInt32LE(resMapSize, 4);
	for (let i = 0; i < resIds.length; i++) {
		resMapChunk.writeUInt32LE(resIds[i], 8 + i * 4);
	}

	const makeStartElem = (
		nameIdx: number,
		attrs: Array<{ ns: number; name: number; rawVal: number; dataType: number; data: number }>
	): Buffer => {
		const size = 16 + 20 + attrs.length * 20;
		const b = Buffer.alloc(size);
		b.writeUInt16LE(RES_XML_START_ELEMENT_TYPE, 0);
		b.writeUInt16LE(16, 2);
		b.writeUInt32LE(size, 4);
		b.writeUInt32LE(1, 8);  // lineNumber
		b.writeInt32LE(-1, 12); // comment
		b.writeInt32LE(-1, 16); // ns
		b.writeInt32LE(nameIdx, 20);
		b.writeUInt16LE(20, 24); // attributeStart
		b.writeUInt16LE(20, 26); // attributeSize
		b.writeUInt16LE(attrs.length, 28);
		for (let i = 0; i < attrs.length; i++) {
			const off = 36 + i * 20;
			const a = attrs[i];
			b.writeInt32LE(a.ns, off);
			b.writeInt32LE(a.name, off + 4);
			b.writeInt32LE(a.rawVal, off + 8);
			b.writeUInt16LE(8, off + 12);
			b.writeUInt8(0, off + 14);
			b.writeUInt8(a.dataType, off + 15);
			b.writeInt32LE(a.data, off + 16);
		}
		return b;
	};

	const manifestElem = makeStartElem(7, [
		{ ns: -1, name: 6, rawVal: 11, dataType: 0x03, data: 11 },   // package
		{ ns: 0, name: 4, rawVal: -1, dataType: 0x10, data: 1 },     // versionCode=1
		{ ns: 0, name: 5, rawVal: 15, dataType: 0x03, data: 15 },    // versionName="1.0.0"
	]);
	const usesSdkElem = makeStartElem(8, [
		{ ns: 0, name: 3, rawVal: -1, dataType: 0x10, data: 23 },    // minSdkVersion=23
	]);
	const appElem = makeStartElem(9, [
		{ ns: 0, name: 0, rawVal: 13, dataType: 0x03, data: 13 },    // label="AutoLuaTemplate"
	]);
	const metaElem = makeStartElem(10, [
		{ ns: 0, name: 1, rawVal: 16, dataType: 0x03, data: 16 },    // name="com.autolua.project_name"
		{ ns: 0, name: 2, rawVal: 14, dataType: 0x03, data: 14 },    // value="autolua_template"
	]);

	const body = Buffer.concat([stringPoolChunk, resMapChunk, manifestElem, usesSdkElem, appElem, metaElem]);
	const root = Buffer.allocUnsafe(8);
	root.writeUInt16LE(RES_XML_TYPE, 0);
	root.writeUInt16LE(8, 2);
	root.writeUInt32LE(8 + body.length, 4);
	return Buffer.concat([root, body]);
}

// ==================== Tests ====================

suite('AutoLua2 APK Toolchain & Security Helpers', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	suite('luaQuote', () => {
		test('escapes ASCII quotes, backslashes, and control characters', () => {
			assert.strictEqual(luaQuote('hello'), '"hello"');
			assert.strictEqual(luaQuote('a"b\\c\nd\re\tf'), '"a\\"b\\\\c\\nd\\re\\tf"');
			// 3-digit decimal escape ensures a trailing digit is never absorbed
			assert.strictEqual(luaQuote('\x001'), '"\\0001"');
			assert.strictEqual(luaQuote('\x1b2'), '"\\0272"');
		});

		test('encodes UTF-8 multibyte text as \\ddd bytes and never emits \\uXXXX', () => {
			const quoted = luaQuote('中文');
			assert.ok(!quoted.includes('\\u'));
			assert.strictEqual(quoted, '"\\228\\184\\173\\230\\150\\135"');
		});
	});

	suite('shellUtil', () => {
		test('shQuote safely quotes POSIX shell metacharacters', () => {
			assert.strictEqual(shQuote('plain'), `'plain'`);
			assert.strictEqual(shQuote(`a'b`), `'a'\\''b'`);
			assert.strictEqual(shQuote('$(id); rm -rf /'), `'$(id); rm -rf /'`);
		});

		test('assertValidPackageName accepts valid ids and rejects injection payloads', () => {
			assert.strictEqual(assertValidPackageName('com.example.my_app1'), 'com.example.my_app1');
			assert.throws(() => assertValidPackageName(''));
			assert.throws(() => assertValidPackageName('single'));
			assert.throws(() => assertValidPackageName('1com.bad'));
			assert.throws(() => assertValidPackageName('com.bad;id'));
			assert.throws(() => assertValidPackageName('com.bad$(id)'));
			assert.throws(() => assertValidPackageName(`com.${'a'.repeat(260)}`));
		});

		test('sanitizePathSegment removes unsafe chars and rejects dot segments', () => {
			assert.strictEqual(sanitizePathSegment('my-project'), 'my-project');
			assert.strictEqual(sanitizePathSegment('..'), 'project');
			assert.strictEqual(sanitizePathSegment('.'), 'project');
			assert.strictEqual(sanitizePathSegment('...'), 'project');
			assert.strictEqual(sanitizePathSegment('   '), 'project');
			assert.strictEqual(sanitizePathSegment('a/b\\c:$d`e'), 'a_b_c__d_e');
		});

		test('isPathInside and resolveInside enforce root containment', () => {
			const root = path.resolve(os.tmpdir(), 'al2-root-test');
			assert.strictEqual(isPathInside(root, root), true);
			assert.strictEqual(isPathInside(root, path.join(root, 'res', 'icon.png')), true);
			assert.strictEqual(isPathInside(root, path.join(root, '..hidden', 'file.txt')), true);
			assert.strictEqual(isPathInside(root, path.resolve(root, '..', 'outside.png')), false);
			assert.strictEqual(isPathInside(root, `${root}-sibling`), false);
			if (process.platform === 'win32') {
				const flipped = root[0] === root[0].toUpperCase()
					? root[0].toLowerCase() + root.slice(1)
					: root[0].toUpperCase() + root.slice(1);
				assert.strictEqual(isPathInside(root, flipped), true);
			}

			assert.strictEqual(resolveInside(root, 'src/main.lua'), path.join(root, 'src', 'main.lua'));
			assert.throws(() => resolveInside(root, '../escape.txt'));
		});
	});

	suite('mergeExcludePatterns & collectProjectFiles', () => {
		test('never drops mandatory deny list or default exclusions', () => {
			const emptyMerged = mergeExcludePatterns([]);
			for (const p of MANDATORY_EXCLUDE_PATTERNS) {
				assert.ok(emptyMerged.includes(p), `missing mandatory pattern: ${p}`);
			}
			for (const p of DEFAULT_EXCLUDE_PATTERNS) {
				assert.ok(emptyMerged.includes(p), `missing default pattern: ${p}`);
			}

			const custom = mergeExcludePatterns(['*.tmp', '  # comment', '', 'CUSTOM.LOG', 'custom.log']);
			assert.ok(custom.includes('*.tmp'));
			assert.ok(custom.includes('CUSTOM.LOG'));
			assert.strictEqual(custom.filter(p => p.toLowerCase() === 'custom.log').length, 1);
		});

		test('collectProjectFiles excludes keystores, keys, .env, and build artifacts even with empty user list', async () => {
			const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'al2-zip-excl-'));
			try {
				await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
				await fs.mkdir(path.join(tmpDir, 'build'), { recursive: true });
				await fs.mkdir(path.join(tmpDir, '.git'), { recursive: true });
				await fs.writeFile(path.join(tmpDir, 'package.json'), '{"name":"demo"}');
				await fs.writeFile(path.join(tmpDir, 'src', 'main.lua'), 'print(1)');
				await fs.writeFile(path.join(tmpDir, 'release.jks'), 'secret');
				await fs.writeFile(path.join(tmpDir, 'app.keystore'), 'secret');
				await fs.writeFile(path.join(tmpDir, 'cert.pem'), 'secret');
				await fs.writeFile(path.join(tmpDir, 'priv.key'), 'secret');
				await fs.writeFile(path.join(tmpDir, 'bundle.p12'), 'secret');
				await fs.writeFile(path.join(tmpDir, '.env'), 'SECRET=1');
				await fs.writeFile(path.join(tmpDir, '.env.production'), 'SECRET=2');
				await fs.writeFile(path.join(tmpDir, 'debug-signing.json'), '{}');
				await fs.writeFile(path.join(tmpDir, 'build', 'out.apk'), 'apk');
				await fs.writeFile(path.join(tmpDir, '.git', 'config'), 'git');

				const files = await collectProjectFiles(tmpDir, []);
				assert.deepStrictEqual(files, ['package.json', 'src/main.lua']);
			} finally {
				await fs.rm(tmpDir, { recursive: true, force: true });
			}
		});
	});

	suite('toolPaths & gradleRunner security', () => {
		test('rejects cmd.exe metacharacters', () => {
			assert.strictEqual(isCmdSafeArg('C:\\Program Files\\Repo\\gradlew.bat'), true);
			for (const bad of ['x" & calc & "', '%PATH%', '!VAR!', 'a^b', 'a|b', 'a<b', 'a>b', 'a\nb', 'a\0b']) {
				assert.strictEqual(isCmdSafeArg(bad), false, `expected unsafe: ${bad}`);
				assert.throws(() => assertCmdSafeArg(bad, 'arg'));
			}
			assert.strictEqual(buildCmdLine('C:\\repo\\gradlew.bat', ['--no-daemon']), '""C:\\repo\\gradlew.bat" "--no-daemon""');
			assert.throws(() => buildCmdLine('C:\\repo\\gradlew.bat', ['--foo="bar"']));
		});

		test('validates structured fields and redacts signing passwords in displayCmd', async () => {
			validateStructuredBuildFields({
				applicationId: 'com.example.demo',
				versionName: '1.2.3-beta',
				versionCode: 42,
				abis: ['arm64-v8a'],
				launchMode: 'showUiThenRun',
			});
			assert.throws(() => validateStructuredBuildFields({ applicationId: 'bad;pkg' }));
			assert.throws(() => validateStructuredBuildFields({ versionName: '1.0 & calc' }));
			assert.throws(() => validateStructuredBuildFields({ versionCode: 0 }));
			assert.throws(() => validateStructuredBuildFields({ abis: ['mips64'] }));

			const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'al2-gradle-'));
			try {
				const props = buildGradleProperties({
					projectRoot: tmpDir,
					release: true,
					offline: false,
					appName: 'My "App" & %PATH%',
					applicationId: 'com.example.demo',
					icon: 'res/icon.png',
					signing: {
						keystorePath: path.join(tmpDir, 'k.jks'),
						keystorePassword: 'super-secret-store-pass',
						keyAlias: 'release',
						keyPassword: 'super-secret-key-pass',
					},
				});
				assert.strictEqual(props.get('standaloneAppName'), 'My "App" & %PATH%');
				const display = describeGradleInvocation('gradlew.bat', [':app:assembleStandaloneRelease'], props);
				assert.ok(!display.includes('super-secret-store-pass'));
				assert.ok(!display.includes('super-secret-key-pass'));
				assert.ok(display.includes('signingStorePassword=******'));
				assert.ok(display.includes('signingKeyPassword=******'));

				assert.throws(() => buildGradleProperties({
					projectRoot: tmpDir,
					release: false,
					offline: false,
					icon: '../outside.png',
				}));
			} finally {
				await fs.rm(tmpDir, { recursive: true, force: true });
			}
		});
	});

	suite('axmlPatcher', () => {
		test('rejects malformed or out-of-bounds AXML buffers with AxmlFormatError', () => {
			assert.throws(() => readAxmlMinSdkVersion(Buffer.alloc(0)), AxmlFormatError);
			assert.throws(() => readAxmlMinSdkVersion(Buffer.from('not-axml')), AxmlFormatError);

			// Declared size exceeds actual buffer length
			const badSize = Buffer.alloc(16);
			badSize.writeUInt16LE(0x0003, 0);
			badSize.writeUInt16LE(8, 2);
			badSize.writeUInt32LE(9999, 4);
			assert.throws(() => readAxmlMinSdkVersion(badSize), AxmlFormatError);

			// StartElement with attributeSize < 20
			const valid = buildMinimalAxml(true);
			const corrupted = Buffer.from(valid);
			// Find first StartElement (0x0102)
			let idx = -1;
			for (let off = 8; off + 8 <= corrupted.length; ) {
				const t = corrupted.readUInt16LE(off);
				const sz = corrupted.readUInt32LE(off + 4);
				if (t === 0x0102) {
					idx = off;
					break;
				}
				off += sz;
			}
			assert.ok(idx > 0);
			corrupted.writeUInt16LE(8, idx + 26); // corrupt attributeSize to 8 (< 20)
			assert.throws(() => readAxmlMinSdkVersion(corrupted), AxmlFormatError);
		});

		test('round-trips UTF-8 and UTF-16 AXML and enforces 0x7FFF string length limit', () => {
			for (const utf8 of [true, false]) {
				const raw = buildMinimalAxml(utf8);
				assert.strictEqual(readAxmlMinSdkVersion(raw), 23);

				const patched = patchAndroidManifestAxml(raw, {
					placeholderPackage: 'com.autolua.template.standalone',
					placeholderAppName: 'AutoLuaTemplate',
					placeholderProjectName: 'autolua_template',
					newPackage: 'com.example.demo',
					newAppName: 'DemoApp',
					newProjectName: 'demo_proj',
					newVersionName: '2.5.0',
					newVersionCode: 25,
				});
				assert.strictEqual(readAxmlMinSdkVersion(patched), 23);

				const encoding: BufferEncoding = utf8 ? 'utf8' : 'utf16le';
				const text = patched.toString(encoding);
				assert.ok(text.includes('com.example.demo'));
				assert.ok(text.includes('com.example.demo.androidx-startup'));
				assert.ok(!text.includes('com.autolua.template.standalone'));
				assert.ok(text.includes('DemoApp'));
				assert.ok(text.includes('demo_proj'));
				assert.ok(text.includes('2.5.0'));

				assert.throws(() => patchAndroidManifestAxml(raw, {
					placeholderPackage: 'com.autolua.template.standalone',
					placeholderAppName: 'AutoLuaTemplate',
					placeholderProjectName: 'autolua_template',
					newPackage: 'com.example.demo',
					newAppName: 'A'.repeat(0x8000),
					newProjectName: 'demo_proj',
					newVersionName: '1.0',
					newVersionCode: 1,
				}), AxmlFormatError);
			}
		});
	});

	suite('luaCrypto (AL2E obfuscation envelope)', () => {
		test('produces deterministic AL2E v1 header/length and round-trips cleanly', () => {
			const src = Buffer.from('local x = 123\n'.repeat(10), 'utf8');
			const env1 = obfuscateLuaScript(src, 'src/main.lua', false);
			const env2 = obfuscateLuaScript(src, 'src/main.lua', false);
			const envOtherPath = obfuscateLuaScript(src, 'src/other.lua', false);

			assert.strictEqual(isObfuscatedLua(env1), true);
			assert.strictEqual(isObfuscatedLua(src), false);
			assert.strictEqual(env1.subarray(0, 4).toString('ascii'), 'AL2E');
			assert.strictEqual(env1[4], 0x01);
			assert.strictEqual(env1[5], 0x00);
			assert.strictEqual(env1.length, 18 + src.length + 8);
			assert.ok(env1.equals(env2), 'obfuscation must be deterministic for same path+content');
			assert.ok(!env1.equals(envOtherPath), 'different relPath must yield different nonce/output');

			const out = deobfuscateLuaScript(env1);
			assert.strictEqual(out.isBytecode, false);
			assert.ok(out.plain.equals(src));

			const bcEnv = obfuscateLuaScript(Buffer.from([0x1b, 0x4c, 0x75, 0x61]), 'src/a.lua', true);
			assert.strictEqual(bcEnv[5], 0x01);
			const bcOut = deobfuscateLuaScript(bcEnv);
			assert.strictEqual(bcOut.isBytecode, true);
			assert.deepStrictEqual(Array.from(bcOut.plain), [0x1b, 0x4c, 0x75, 0x61]);

			// Bit flip in payload fails tag check
			const tampered = Buffer.from(env1);
			tampered[20] ^= 0x01;
			assert.throws(() => deobfuscateLuaScript(tampered));
			assert.throws(() => deobfuscateLuaScript(Buffer.from('AL2E\x01')));
		});

		test('compileLuaToBytecode respects pre-aborted AbortSignal', async () => {
			const ac = new AbortController();
			ac.abort();
			await assert.rejects(
				() => compileLuaToBytecode('nonexistent-luac', Buffer.from('return 1'), 'src/main.lua', { signal: ac.signal }),
				/取消/
			);
		});
	});

	suite('apkSigner helpers', () => {
		test('readDerElement enforces bounds and rejects unsupported encodings', () => {
			assert.throws(() => readDerElement(Buffer.alloc(0), 0));
			assert.throws(() => readDerElement(Buffer.from([0x30]), 0));
			assert.throws(() => readDerElement(Buffer.from([0x1f, 0x01, 0x00]), 0)); // high tag
			assert.throws(() => readDerElement(Buffer.from([0x30, 0x80, 0x00]), 0)); // indefinite length
			assert.throws(() => readDerElement(Buffer.from([0x30, 0x85, 0, 0, 0, 0, 1]), 0)); // >4 len bytes
			assert.throws(() => readDerElement(Buffer.from([0x30, 0x10, 0x01, 0x02]), 0)); // length past EOF

			const ok = readDerElement(Buffer.from([0x02, 0x02, 0x01, 0x02]), 0);
			assert.strictEqual(ok.tag, 0x02);
			assert.strictEqual(ok.contentStart, 2);
			assert.strictEqual(ok.end, 4);
		});

		test('firstPemCertificate extracts only the leaf certificate from a PEM chain', () => {
			const chain = [
				'-----BEGIN CERTIFICATE-----\nLEAFDATA\n-----END CERTIFICATE-----',
				'-----BEGIN CERTIFICATE-----\nINTERMEDIATE\n-----END CERTIFICATE-----',
			].join('\n');
			assert.strictEqual(firstPemCertificate(chain), '-----BEGIN CERTIFICATE-----\nLEAFDATA\n-----END CERTIFICATE-----');
			assert.throws(() => firstPemCertificate('no pem here'));
		});

		test('self-signed cert round-trips through X509Certificate, checkPrivateKey, and extractCertFields', () => {
			const pair1 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
			const pair2 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
			const ecPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
			const pubDer = pair1.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
			const selfSigned = buildSelfSignedIdentity(pair1.privateKey, pubDer);

			const x509 = new crypto.X509Certificate(selfSigned.certDer);
			const verified = identityFromCertAndKey(x509, pair1.privateKey);
			assert.ok(verified.serialDer.equals(selfSigned.serialDer));
			assert.ok(verified.issuerDer.equals(selfSigned.issuerDer));

			// Mismatched private key rejected
			assert.throws(() => identityFromCertAndKey(x509, pair2.privateKey));
			// Non-RSA private key rejected
			assert.throws(() => identityFromCertAndKey(x509, ecPair.privateKey));
			// Trailing garbage rejected by extractCertFields
			assert.throws(() => extractCertFields(Buffer.concat([selfSigned.certDer, Buffer.from([0x00])])));
		});

		test('writeAlignedZip aligns stored .so to 16 KiB and other stored entries to 4 bytes', () => {
			const zip = writeAlignedZip([
				{ name: 'resources.arsc', data: Buffer.from('arsc'), method: 0 },
				{ name: 'lib/arm64-v8a/libdemo.so', data: Buffer.from('ELFDATA'), method: 0 },
			]);
			// Parse LFH #0
			const nameLen0 = zip.buffer.readUInt16LE(26);
			const extraLen0 = zip.buffer.readUInt16LE(28);
			const compSize0 = zip.buffer.readUInt32LE(18);
			const dataStart0 = 30 + nameLen0 + extraLen0;
			assert.strictEqual(dataStart0 % 4, 0);

			// Parse LFH #1 (.so)
			const lfh1 = dataStart0 + compSize0;
			assert.strictEqual(zip.buffer.readUInt32LE(lfh1), 0x04034b50);
			const nameLen1 = zip.buffer.readUInt16LE(lfh1 + 26);
			const extraLen1 = zip.buffer.readUInt16LE(lfh1 + 28);
			const dataStart1 = lfh1 + 30 + nameLen1 + extraLen1;
			assert.strictEqual(dataStart1 % 16384, 0, `expected 16384-byte alignment, got offset ${dataStart1}`);
		});
	});

	suite('apkRepackager integrity & brand assets', () => {
		test('detectImageFormat validates PNG, JPEG, and WebP magic headers', () => {
			assert.strictEqual(detectImageFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])), 'png');
			assert.strictEqual(detectImageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpg');
			assert.strictEqual(detectImageFormat(Buffer.from('RIFF\x24\x00\x00\x00WEBP', 'latin1')), 'webp');
			assert.strictEqual(detectImageFormat(Buffer.from('not an image at all')), undefined);
			assert.strictEqual(detectImageFormat(Buffer.alloc(2)), undefined);
		});

		test('resolveBrandAsset enforces project boundary, allowedAssetPaths, and magic bytes', async () => {
			const base = await fs.mkdtemp(path.join(os.tmpdir(), 'al2-brand-'));
			const proj = path.join(base, 'proj');
			const extPng = path.join(base, 'picked.png');
			const fakePng = path.join(proj, 'fake.png');
			const validPng = path.join(proj, 'res', 'icon.png');
			const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
			try {
				await fs.mkdir(path.join(proj, 'res'), { recursive: true });
				await fs.writeFile(validPng, pngBytes);
				await fs.writeFile(extPng, pngBytes);
				await fs.writeFile(fakePng, Buffer.from('plain text masquerading as png'));

				const okInside = await resolveBrandAsset(proj, 'res/icon.png', 'icon');
				assert.strictEqual(okInside?.ext, 'png');
				assert.strictEqual(okInside?.isExternal, false);

				// Traversal and unauthorized external path are rejected
				await assert.rejects(() => resolveBrandAsset(proj, '../picked.png', 'icon'));
				await assert.rejects(() => resolveBrandAsset(proj, extPng, 'icon'));

				// Explicitly dialog-picked path is permitted
				const okAllowed = await resolveBrandAsset(proj, extPng, 'icon', new Set([extPng]));
				assert.strictEqual(okAllowed?.ext, 'png');
				assert.strictEqual(okAllowed?.isExternal, true);

				// Invalid image magic bytes rejected
				await assert.rejects(() => resolveBrandAsset(proj, 'fake.png', 'icon'));
			} finally {
				await fs.rm(base, { recursive: true, force: true });
			}
		});

		test('verifyFileIntegrity validates SHA-256 and byte length and throws IntegrityError on mismatch', async () => {
			const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'al2-hash-'));
			const filePath = path.join(tmpDir, 'sample.apk');
			const data = Buffer.from('synthetic-apk-payload');
			const goodSha = crypto.createHash('sha256').update(data).digest('hex');
			const badSha = '0'.repeat(64);
			try {
				await fs.writeFile(filePath, data);
				assert.strictEqual(verifyFileIntegritySync(filePath, goodSha, data.length, 'sample'), goodSha);
				assert.strictEqual(await verifyFileIntegrity(filePath, goodSha.toUpperCase(), data.length, 'sample'), goodSha);

				assert.throws(() => verifyFileIntegritySync(filePath, undefined, data.length, 'sample'), IntegrityError);
				assert.throws(() => verifyFileIntegritySync(filePath, badSha, data.length, 'sample'), IntegrityError);
				assert.throws(() => verifyFileIntegritySync(filePath, goodSha, data.length + 1, 'sample'), IntegrityError);
				await assert.rejects(() => verifyFileIntegrity(filePath, badSha, data.length, 'sample'), IntegrityError);
				await assert.rejects(() => verifyFileIntegrity(filePath, goodSha, data.length - 1, 'sample'), IntegrityError);
			} finally {
				await fs.rm(tmpDir, { recursive: true, force: true });
			}
		});
	});
});
