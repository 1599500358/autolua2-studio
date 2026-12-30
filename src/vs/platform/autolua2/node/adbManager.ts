/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { ChildProcessWithoutNullStreams, execFile, spawn } from 'child_process';
import * as fs from 'fs/promises';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { AGENT_APP_PACKAGE, STANDALONE_PKG_PREFIX, isValidAndroidAppId } from '../common/autolua2.js';
import { AdbDeviceInfo, RemoteProjectEntry, StandalonePackageMeta, UiNodeBounds, UiNodeInfo } from '../common/autolua2TypesModel.js';
import { assertValidPackageName, sanitizePathSegment, shQuote } from './shellUtil.js';
import { collectProjectFiles, computeProjectStamp } from './zip.js';

export { AGENT_APP_PACKAGE, STANDALONE_PKG_PREFIX };

/** Directory name used for a project on the device (`.../files/standalone/<name>`); never `.`/`..` or containing separators. */
export function toRemoteProjectDirName(projectName: string): string {
  return sanitizePathSegment(projectName, 'standalone');
}

/** True if `value` contains ASCII control characters (incl. NUL, CR, LF) or DEL. */
function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * True if `name` (one line of device `ls` output) is safe to use as a single remote path segment.
 * Rejects separators, NUL, quotes, `$`, backticks, backslashes, control chars and `.`/`..`.
 */
function isSafeRemoteEntryName(name: string): boolean {
  return Boolean(name) && name !== '.' && name !== '..' && !/[/\\'"$`]/.test(name) && !hasControlChars(name);
}

/** Throw unless `remotePath` is an absolute device path without `..` segments or control characters. */
function assertSafeRemotePath(remotePath: string): string {
  if (typeof remotePath !== 'string' || !remotePath.startsWith('/') || hasControlChars(remotePath)
    || remotePath.split('/').some((seg) => seg === '..')) {
    throw new Error(`非法的设备路径: ${JSON.stringify(remotePath)}`);
  }
  return remotePath;
}

function unescapeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/&amp;/g, '&');
}

function parseBounds(raw: string): UiNodeBounds {
  const m = raw.match(/\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\s*\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]/);
  if (!m) {
    return { left: 0, top: 0, right: 0, bottom: 0 };
  }
  return {
    left: Number.parseInt(m[1], 10),
    top: Number.parseInt(m[2], 10),
    right: Number.parseInt(m[3], 10),
    bottom: Number.parseInt(m[4], 10),
  };
}

export function parseUiHierarchyXml(xml: string): UiNodeInfo | null {
  const tagRe = /<(\/?)node\b((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
  const attrRe = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const stack: UiNodeInfo[] = [];
  const roots: UiNodeInfo[] = [];
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml)) !== null) {
    const isClose = match[1] === '/';
    const attrStr = match[2] ?? '';
    const isSelfClose = match[3] === '/';
    if (isClose) {
      stack.pop();
      continue;
    }
    const attrs: Record<string, string> = {};
    attrRe.lastIndex = 0;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrStr)) !== null) {
      attrs[am[1]] = unescapeXml(am[2] ?? am[3] ?? '');
    }
    const node: UiNodeInfo = {
      index: Number.parseInt(attrs['index'] ?? '0', 10) || 0,
      text: attrs['text'] ?? '',
      contentDesc: attrs['content-desc'] ?? '',
      resourceId: attrs['resource-id'] ?? '',
      className: attrs['class'] ?? '',
      packageName: attrs['package'] ?? '',
      bounds: parseBounds(attrs['bounds'] ?? ''),
      clickable: attrs['clickable'] === 'true',
      enabled: attrs['enabled'] !== 'false',
      checked: attrs['checked'] === 'true',
      scrollable: attrs['scrollable'] === 'true',
      focusable: attrs['focusable'] === 'true',
      children: [],
    };
    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      roots.push(node);
    }
    if (!isSelfClose) {
      stack.push(node);
    }
  }
  if (roots.length === 0) {
    return null;
  }
  if (roots.length === 1) {
    return roots[0];
  }
  let left = Infinity;
  let top = Infinity;
  let right = 0;
  let bottom = 0;
  for (const r of roots) {
    if (r.bounds.left < left) left = r.bounds.left;
    if (r.bounds.top < top) top = r.bounds.top;
    if (r.bounds.right > right) right = r.bounds.right;
    if (r.bounds.bottom > bottom) bottom = r.bounds.bottom;
  }
  return {
    index: 0,
    text: '',
    contentDesc: '',
    resourceId: '',
    className: 'hierarchy',
    packageName: roots[0].packageName,
    bounds: {
      left: Number.isFinite(left) ? left : 0,
      top: Number.isFinite(top) ? top : 0,
      right,
      bottom,
    },
    clickable: false,
    enabled: true,
    checked: false,
    scrollable: false,
    focusable: false,
    children: roots,
  };
}

export interface AdbExecResult {
  stdout: string;
  stderr: string;
}

export class AdbManager {
  private logcatProc: ChildProcessWithoutNullStreams | undefined;
  private logcatSerial: string | undefined;

  constructor(private readonly getAdbPath: () => string) {}

  public exec(args: string[], timeoutMs = 20000): Promise<AdbExecResult> {
    return new Promise((resolve, reject) => {
      execFile(
        this.getAdbPath(),
        args,
        { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
        (err, stdout, stderr) => {
          if (err) {
            const msg = stderr?.trim() || err.message;
            reject(new Error(`adb ${args.join(' ')} 失败: ${msg}`));
            return;
          }
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
        }
      );
    });
  }

  public execBinary(args: string[], timeoutMs = 15000): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      execFile(
        this.getAdbPath(),
        args,
        { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: 'buffer' },
        (err, stdout, stderr) => {
          if (err) {
            const msg = stderr ? stderr.toString('utf8').trim() : err.message;
            reject(new Error(`adb ${args.join(' ')} 失败: ${msg}`));
            return;
          }
          resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
        }
      );
    });
  }

  public async shell(serial: string, cmd: string, timeoutMs = 15000): Promise<string> {
    const res = await this.exec(['-s', serial, 'shell', cmd], timeoutMs);
    return res.stdout.replace(/\r\n/g, '\n').trim();
  }

  public async listDevices(): Promise<AdbDeviceInfo[]> {
    try {
      const { stdout } = await this.exec(['devices', '-l'], 10000);
      const devices: AdbDeviceInfo[] = [];
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue;
        const parts = line.split(/\s+/);
        if (parts.length < 2) continue;
        const serial = parts[0];
        const rawState = parts[1];
        const state: AdbDeviceInfo['state'] =
          rawState === 'device' || rawState === 'offline' || rawState === 'unauthorized' ? rawState : 'unknown';
        const info: AdbDeviceInfo = { serial, state };
        for (const token of parts.slice(2)) {
          const [k, v] = token.split(':');
          if (!v) continue;
          if (k === 'model') info.model = v;
          else if (k === 'product') info.product = v;
          else if (k === 'device') info.device = v;
          else if (k === 'transport_id') info.transportId = v;
        }
        devices.push(info);
      }
      return devices;
    } catch {
      return [];
    }
  }

  public async inspectDevice(serial: string): Promise<AdbDeviceInfo> {
    const base: AdbDeviceInfo = { serial, state: 'device' };
    const [model, rel, sdk, abi, size, density, pkgs, ip, su, standaloneList] = await Promise.all([
      this.shell(serial, 'getprop ro.product.model').catch(() => ''),
      this.shell(serial, 'getprop ro.build.version.release').catch(() => ''),
      this.shell(serial, 'getprop ro.build.version.sdk').catch(() => ''),
      this.shell(serial, 'getprop ro.product.cpu.abilist').catch(() => ''),
      this.shell(serial, 'wm size').catch(() => ''),
      this.shell(serial, 'wm density').catch(() => ''),
      this.shell(serial, 'pm list packages').catch(() => ''),
      this.shell(serial, 'ip route').catch(() => ''),
      this.shell(serial, 'which su').catch(() => ''),
      this.findStandalonePackages(serial).catch(() => [] as StandalonePackageMeta[]),
    ]);

    if (model) base.model = model;
    if (rel) base.androidVersion = rel;
    const sdkNum = Number.parseInt(sdk, 10);
    if (Number.isFinite(sdkNum)) base.sdkInt = sdkNum;
    if (abi) base.abiList = abi;
    const sizeMatch = size.match(/(\d+x\d+)/g);
    if (sizeMatch && sizeMatch.length > 0) base.resolution = sizeMatch[sizeMatch.length - 1];
    const denMatch = density.match(/(\d+)/g);
    if (denMatch && denMatch.length > 0) base.density = Number.parseInt(denMatch[denMatch.length - 1], 10);
    const ipMatch = ip.match(/src\s+(\d+\.\d+\.\d+\.\d+)/);
    if (ipMatch) base.ipAddress = ipMatch[1];
    base.hasRoot = su.length > 0 && !su.includes('not found');

    const installedSet = new Set(
      pkgs
        .split('\n')
        .map((l) => l.replace(/^package:/, '').trim())
        .filter((p) => isValidAndroidAppId(p))
    );
    const standaloneMap = new Map<string, StandalonePackageMeta>();
    for (const meta of standaloneList) {
      if (meta.packageName && meta.packageName !== AGENT_APP_PACKAGE && (installedSet.size === 0 || installedSet.has(meta.packageName))) {
        standaloneMap.set(meta.packageName, meta);
      }
    }
    for (const p of installedSet) {
      if (p.startsWith(STANDALONE_PKG_PREFIX) && !standaloneMap.has(p)) {
        standaloneMap.set(p, { packageName: p });
      }
    }
    base.standalonePackages = Array.from(standaloneMap.values()).sort((a, b) => a.packageName.localeCompare(b.packageName));
    const allPkgs = new Set<string>(base.standalonePackages.map((s) => s.packageName));
    if (installedSet.has(AGENT_APP_PACKAGE)) {
      allPkgs.add(AGENT_APP_PACKAGE);
    }
    base.autoluaPackages = Array.from(allPkgs).sort();
    return base;
  }

  public async findStandalonePackages(serial: string): Promise<StandalonePackageMeta[]> {
    // Query Android's Activity Resolver Table (`dumpsys package r`): it works across API 22-35
    // (Android 14+ omits <application><meta-data> from `dumpsys package`) and is orders of magnitude
    // smaller/faster than dumping the entire package database. Every standalone app (including
    // arbitrary custom applicationId) exposes com.autolua.autolua2.activity.SplashActivity.
    const out = await this.shell(
      serial,
      `dumpsys package r 2>/dev/null | grep -E '/com\\.autolua\\.autolua2\\.activity\\.(SplashActivity|HomeActivity)([[:space:]]|$)' || true`,
      15000
    ).catch(() => '');
    const found = new Set<string>();
    for (const rawLine of out.split('\n')) {
      const m = rawLine.match(/\b([a-zA-Z0-9_.]+)\/com\.autolua\.autolua2\.activity\.(?:SplashActivity|HomeActivity)\b/);
      if (m && m[1] !== AGENT_APP_PACKAGE && isValidAndroidAppId(m[1])) {
        found.add(m[1]);
      }
    }
    const pkgs = Array.from(found).sort();
    if (pkgs.length === 0) {
      return [];
    }
    // Best-effort resolve projectName for debuggable installs in a single shell round-trip.
    const probeCmd = pkgs
      .map((pkg) => `n=$(ls -1 ${shQuote(`/storage/emulated/0/Android/data/${pkg}/files/standalone`)} 2>/dev/null | head -n 1); [ -n "$n" ] && printf '%s=%s\\n' ${shQuote(pkg)} "$n"`)
      .join('; ');
    const nameOut = await this.shell(serial, `${probeCmd}; true`, 8000).catch(() => '');
    const names = new Map<string, string>();
    for (const line of nameOut.split('\n')) {
      const idx = line.indexOf('=');
      if (idx > 0) {
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if (k && v && isSafeRemoteEntryName(v)) names.set(k, v);
      }
    }
    return pkgs.map((packageName) => ({ packageName, projectName: names.get(packageName) }));
  }

  public async isPackageDebuggable(serial: string, packageName: string): Promise<boolean> {
    assertValidPackageName(packageName);
    const out = await this.shell(serial, `dumpsys package ${shQuote(packageName)} 2>/dev/null | grep -E '(pkgFlags|flags)=\\[' | head -n 4 || true`, 10000);
    return /\b(?:pkgF|f)lags=\[[^\]]*\bDEBUGGABLE\b/.test(out);
  }

  public async getPackageVersionInfo(serial: string, packageName: string): Promise<{ versionCode: number; versionName: string } | undefined> {
    assertValidPackageName(packageName);
    const out = await this.shell(
      serial,
      `dumpsys package ${shQuote(packageName)} 2>/dev/null | grep -E 'versionCode=|versionName=' | head -n 4 || true`,
      8000
    ).catch(() => '');
    const vcMatch = out.match(/versionCode=(\d+)/);
    const vnMatch = out.match(/versionName=([^\s]+)/);
    if (!vcMatch) {
      return undefined;
    }
    return {
      versionCode: Number.parseInt(vcMatch[1], 10) || 0,
      versionName: vnMatch?.[1] ?? '',
    };
  }

  public async activateShellServer(serial: string, packageName: string): Promise<string> {
    assertValidPackageName(packageName);
    const pkgPathOut = await this.shell(serial, `pm path ${shQuote(packageName)} 2>/dev/null | head -n 1 || true`, 8000);
    const apkPath = pkgPathOut.replace(/^package:/, '').trim();
    if (!apkPath) {
      throw new Error(`设备上未安装 ${packageName}，无法启动 ADB Shell 引擎服务。`);
    }
    assertSafeRemotePath(apkPath);
    const libDirOut = await this.shell(
      serial,
      `dumpsys package ${shQuote(packageName)} 2>/dev/null | grep -m 1 'legacyNativeLibraryDir=' || true`,
      8000
    ).catch(() => '');
    const legacyDirRaw = libDirOut.replace(/^.*legacyNativeLibraryDir=/, '').trim();
    const legacyDir = legacyDirRaw.startsWith('/') && !hasControlChars(legacyDirRaw) ? legacyDirRaw : '';
    const abiSub = await this.shell(
      serial,
      `if [ -d ${shQuote(`${legacyDir}/arm64`)} ]; then echo arm64; elif [ -d ${shQuote(`${legacyDir}/x86_64`)} ]; then echo x86_64; elif [ -d ${shQuote(`${legacyDir}/arm`)} ]; then echo arm; elif [ -d ${shQuote(`${legacyDir}/x86`)} ]; then echo x86; fi`,
      5000
    ).catch(() => '');
    const libPath = legacyDir && abiSub.trim() ? `${legacyDir}/${abiSub.trim()}` : `${apkPath.slice(0, apkPath.lastIndexOf('/'))}/lib/arm64`;
    const is64 = libPath.includes('64');
    const appProc = is64 ? '/system/bin/app_process64' : '/system/bin/app_process';
    const safePkg = packageName.replace(/[^a-zA-Z0-9_.]/g, '_');
    const socketName = `autolua2_shell_${safePkg}`;
    const waitAndExec = `i=0; while [ "$i" -lt 50 ]; do grep -Fq ${shQuote(`@${socketName}`)} /proc/net/unix 2>/dev/null && break; i=$((i+1)); sleep 0.2; done; LD_LIBRARY_PATH=${shQuote(libPath)} CLASSPATH=${shQuote(apkPath)} exec ${appProc} /system/bin com.autolua.engine.core.root.Server --socket=${socketName} --socket-only`;
    const cmd = `nohup sh -c ${shQuote(waitAndExec)} >/data/local/tmp/al2_shell_server.log 2>&1 </dev/null &`;
    await this.shell(serial, cmd, 8000);
    return `已通过 ADB Shell (UID 2000) 拉起 ${packageName} 引擎服务 (@${socketName})`;
  }

  public async connectWireless(address: string): Promise<string> {
    const { stdout } = await this.exec(['connect', address], 10000);
    return stdout.trim();
  }

  public async disconnectWireless(address: string): Promise<string> {
    const { stdout } = await this.exec(['disconnect', address], 10000);
    return stdout.trim();
  }

  public async findFreeLocalPort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer();
      server.unref();
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          const port = addr.port;
          server.close(() => resolve(port));
        } else {
          server.close(() => reject(new Error('无法分配本地转发端口')));
        }
      });
    });
  }

  public async forwardPort(serial: string, remotePort: number, preferredLocalPort?: number): Promise<number> {
    const localPort = preferredLocalPort ?? (await this.findFreeLocalPort());
    await this.exec(['-s', serial, 'forward', `tcp:${localPort}`, `tcp:${remotePort}`], 10000);
    return localPort;
  }

  public async removeForward(serial: string, localPort: number): Promise<void> {
    await this.exec(['-s', serial, 'forward', '--remove', `tcp:${localPort}`], 5000).catch(() => undefined);
  }

  public async screencap(serial: string): Promise<Buffer> {
    const png = await this.execBinary(['-s', serial, 'exec-out', 'screencap', '-p'], 25000);
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (png.length < 24 || !png.subarray(0, 8).equals(pngSig)) {
      throw new Error('ADB 截图返回的不是有效 PNG 数据（请检查设备是否处于锁屏或未就绪状态）。');
    }
    return png;
  }

  public async getDeviceState(serial: string): Promise<string> {
    try {
      const { stdout } = await this.exec(['-s', serial, 'get-state'], 5000);
      return stdout.trim() || 'unknown';
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/unauthorized/i.test(msg)) return 'unauthorized';
      if (/offline/i.test(msg)) return 'offline';
      return 'unknown';
    }
  }

  public async isPackageInstalled(serial: string, packageName: string): Promise<boolean> {
    assertValidPackageName(packageName);
    const out = await this.shell(serial, `pm path ${shQuote(packageName)} 2>/dev/null || true`, 10000);
    return out.split('\n').some((line) => line.trim().startsWith('package:'));
  }

  public async hasOverlayPermission(serial: string, packageName: string): Promise<boolean> {
    assertValidPackageName(packageName);
    const out = await this.shell(serial, `appops get ${shQuote(packageName)} SYSTEM_ALERT_WINDOW 2>/dev/null || true`, 5000);
    return /:\s*allow\b/i.test(out);
  }

  public async installApk(serial: string, apkPath: string): Promise<string> {
    const { stdout, stderr } = await this.exec(['-s', serial, 'install', '-r', '-t', apkPath], 180000);
    const combined = `${stdout}\n${stderr}`.trim();
    if (/\bFailure\s*\[/i.test(combined)) {
      throw new Error(`APK 安装失败: ${combined}`);
    }
    return combined;
  }

  public async launchApp(serial: string, packageName: string, options?: { autoStartDebug?: boolean }): Promise<string> {
    assertValidPackageName(packageName);
    const extra = options?.autoStartDebug ? ' --ez AUTO_START_DEBUG true' : '';
    return this.shell(
      serial,
      `am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${shQuote(`${packageName}/com.autolua.autolua2.activity.SplashActivity`)}${extra}`
    );
  }

  public async openStandaloneConfigUi(serial: string, packageName: string): Promise<string> {
    assertValidPackageName(packageName);
    return this.shell(
      serial,
      `am start -n ${shQuote(`${packageName}/com.autolua.autolua2.activity.SplashActivity`)} --ez OPEN_UI_ONLY true`
    );
  }

  public async stopApp(serial: string, packageName: string): Promise<void> {
    assertValidPackageName(packageName);
    if (packageName !== AGENT_APP_PACKAGE) {
      const inner = `am start-foreground-service -n ${shQuote(`${packageName}/com.autolua.autolua2.MainService`)} -a com.autolua.autolua2.ACTION_EXIT_APP`;
      await this.shell(
        serial,
        `su -c ${shQuote(inner)} 2>/dev/null || true`
      ).catch(() => undefined);
    }
    await this.shell(serial, `am force-stop ${shQuote(packageName)}`).catch(() => undefined);
  }

  public async grantCommonPermissions(serial: string, packageName: string): Promise<string[]> {
    assertValidPackageName(packageName);
    const notes: string[] = [];
    try {
      await this.shell(serial, `appops set ${shQuote(packageName)} SYSTEM_ALERT_WINDOW allow`);
      notes.push('SYSTEM_ALERT_WINDOW: allow');
    } catch (e) {
      notes.push(`SYSTEM_ALERT_WINDOW 失败: ${(e as Error).message}`);
    }
    try {
      await this.shell(serial, `pm grant ${shQuote(packageName)} android.permission.POST_NOTIFICATIONS`);
      notes.push('POST_NOTIFICATIONS: granted');
    } catch {
      notes.push('POST_NOTIFICATIONS: 跳过（Android 12 及以下无需单独授予）');
    }
    return notes;
  }

  public async listRemoteProjects(serial: string): Promise<RemoteProjectEntry[]> {
    const results: RemoteProjectEntry[] = [];
    const info = await this.inspectDevice(serial);
    const standalonePkgs: StandalonePackageMeta[] = info.standalonePackages ?? (info.autoluaPackages ?? [])
      .filter((p) => p !== AGENT_APP_PACKAGE)
      .map((packageName): StandalonePackageMeta => ({ packageName }));

    for (const meta of standalonePkgs) {
      const pkg = meta.packageName;
      if (!isValidAndroidAppId(pkg)) {
        continue;
      }
      const base = `/storage/emulated/0/Android/data/${pkg}/files/standalone`;
      const out = await this.shell(serial, `ls -1 ${shQuote(base)} 2>/dev/null || su -c ${shQuote(`ls -1 ${shQuote(base)} 2>/dev/null`)} 2>/dev/null || true`).catch(() => '');
      const names = out.split('\n').map((s) => s.trim()).filter((s) => Boolean(s) && !s.startsWith('ls:') && isSafeRemoteEntryName(s));
      if (names.length === 0 && meta.projectName && isSafeRemoteEntryName(meta.projectName)) {
        results.push({
          packageName: pkg,
          kind: 'standalone',
          name: meta.projectName,
          version: 'private/release',
          remotePath: `/data/user/0/${pkg}/files/project`,
        });
        continue;
      }
      for (const name of names) {
        const pkgJsonRaw = await this.shell(serial, `cat ${shQuote(`${base}/${name}/package.json`)} 2>/dev/null || true`).catch(() => '');
        let version = 'standalone';
        try {
          const parsed = JSON.parse(pkgJsonRaw);
          if (typeof parsed.version === 'string') version = parsed.version;
        } catch {
          // ignore
        }
        results.push({
          packageName: pkg,
          kind: 'standalone',
          name,
          version,
          remotePath: `${base}/${name}`,
        });
      }
    }
    return results;
  }

  private async runPrivilegedOrRunAs(serial: string, packageName: string, cmd: string): Promise<void> {
    assertValidPackageName(packageName);
    try {
      await this.shell(serial, `run-as ${shQuote(packageName)} sh -c ${shQuote(cmd)}`, 60000);
      return;
    } catch {
      // fall through to su
    }
    await this.shell(serial, `su -c ${shQuote(cmd)}`, 60000);
  }

  /**
   * Hot-pushes a project directly via ADB into a debuggable Standalone App:
   * /storage/emulated/0/Android/data/<pkg>/files/standalone/<name>/
   * Preserves matching preservePaths (default: res/config.json), cleans stale files via manifest,
   * and writes standalone_manifest.txt + standalone_build_stamp.txt.
   */
  public async deployProjectDirect(options: {
    serial: string;
    packageName: string;
    localRoot: string;
    projectName: string;
    projectVersion: string;
    excludePatterns: string[];
    preservePaths?: readonly string[];
  }): Promise<{ remotePath: string; fileCount: number }> {
    const {
      serial,
      packageName,
      localRoot,
      projectName,
      projectVersion,
      excludePatterns,
    } = options;
    assertValidPackageName(packageName);
    if (packageName === AGENT_APP_PACKAGE) {
      throw new Error('AutoLua2 Agent 不再支持项目下发（请在调试连接下直接运行/调试，或打包独立 APK 后热推）。');
    }
    const installed = await this.isPackageInstalled(serial, packageName);
    if (!installed) {
      throw new Error(`设备上未安装独立应用 ${packageName}，请先在打包面板构建并安装 Debug APK。`);
    }
    const debuggable = await this.isPackageDebuggable(serial, packageName);
    if (!debuggable) {
      throw new Error(`目标应用 ${packageName} 为 Release 签名包（项目数据位于私有目录 filesDir/project），不支持 ADB 热推覆盖。请改用 Debug 包，或在打包面板重新打包安装 Release APK。`);
    }

    const preserveList = (options.preservePaths && options.preservePaths.length > 0 ? [...options.preservePaths] : ['res/config.json'])
      .map((p) => p.replace(/\\/g, '/').trim().replace(/^\.\//, ''))
      .filter(Boolean);
    const isPreserved = (rel: string): boolean =>
      preserveList.some((p) => (p.endsWith('/') ? rel.startsWith(p) : rel === p));

    const safeName = toRemoteProjectDirName(projectName);
    const remoteBase = `/storage/emulated/0/Android/data/${packageName}/files/standalone/${safeName}`;

    const files = await collectProjectFiles(localRoot, excludePatterns);
    const fileSet = new Set(files);

    // Check existing preserved files so we do not overwrite user config on device.
    const existingPreserved = new Set<string>();
    const candidatePreserved = files.filter(isPreserved);
    if (candidatePreserved.length > 0) {
      const checks = candidatePreserved
        .map((rel) => `[ -f ${shQuote(`${remoteBase}/${rel}`)} ] && printf '%s\\n' ${shQuote(rel)}`)
        .join('; ');
      const foundOut = await this.shell(serial, `${checks}; true`).catch(() => '');
      for (const line of foundOut.split('\n').map((s) => s.trim()).filter(Boolean)) {
        existingPreserved.add(line);
      }
    }

    const [oldManifestRaw, existingStampRaw] = await Promise.all([
      this.shell(
        serial,
        `cat ${shQuote(`${remoteBase}/standalone_manifest.txt`)} 2>/dev/null || true`
      ).catch(() => ''),
      this.shell(
        serial,
        `cat ${shQuote(`${remoteBase}/standalone_build_stamp.txt`)} 2>/dev/null || true`
      ).catch(() => ''),
    ]);

    const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autolua2-stage-'));
    try {
      const manifestEntries: string[] = [];
      for (const rel of files) {
        if (rel === 'standalone_manifest.txt' || rel === 'standalone_build_stamp.txt') {
          continue;
        }
        manifestEntries.push(rel);
        if (existingPreserved.has(rel)) {
          continue;
        }
        const dst = path.join(stageDir, ...rel.split('/'));
        await fs.mkdir(path.dirname(dst), { recursive: true });
        await fs.copyFile(path.join(localRoot, ...rel.split('/')), dst);
      }

      // Preserve the APK's bundled standalone_build_stamp.txt when already extracted so
      // restarting the standalone app keeps hot-pushed files instead of reverting to APK assets.
      // Installing a newly rebuilt APK produces a new bundled stamp and cleanly upgrades again.
      const existingStamp = existingStampRaw.trim();
      if (!existingStamp) {
        const stamp = await computeProjectStamp(localRoot, projectName, projectVersion, files);
        await fs.writeFile(path.join(stageDir, 'standalone_build_stamp.txt'), stamp, 'utf8');
      }
      await fs.writeFile(path.join(stageDir, 'standalone_manifest.txt'), `${manifestEntries.join('\n')}\n`, 'utf8');

      // Build cleanup command for stale files.
      let cleanCmd: string;
      if (oldManifestRaw.trim()) {
        const stale = oldManifestRaw
          .split('\n')
          .map((s) => s.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
          .filter((rel) => Boolean(rel) && !rel.startsWith('/') && !rel.split('/').includes('..') && !hasControlChars(rel) && !fileSet.has(rel) && !isPreserved(rel));
        cleanCmd = stale.length > 0
          ? stale.map((rel) => `rm -f ${shQuote(`${remoteBase}/${rel}`)}`).join('; ') + `; mkdir -p ${shQuote(remoteBase)}`
          : `mkdir -p ${shQuote(remoteBase)}`;
      } else {
        cleanCmd = `rm -rf ${shQuote(`${remoteBase}/src`)} ${shQuote(`${remoteBase}/ui`)} && mkdir -p ${shQuote(remoteBase)}`;
      }

      try {
        await this.shell(serial, cleanCmd, 30000);
        await this.exec(['-s', serial, 'push', `${stageDir}${path.sep}.`, `${remoteBase}/`], 120000);
      } catch {
        // Android 11+ scoped storage fallback via /data/local/tmp + run-as / su.
        const tmpRemote = `/data/local/tmp/al2_stage_${Date.now()}`;
        await this.shell(serial, `rm -rf ${shQuote(tmpRemote)} && mkdir -p ${shQuote(tmpRemote)}`, 15000);
        try {
          await this.exec(['-s', serial, 'push', `${stageDir}${path.sep}.`, `${tmpRemote}/`], 120000);
          await this.runPrivilegedOrRunAs(
            serial,
            packageName,
            `${cleanCmd} && cp -rf ${shQuote(`${tmpRemote}/.`)} ${shQuote(`${remoteBase}/`)}`
          );
        } finally {
          await this.shell(serial, `rm -rf ${shQuote(tmpRemote)}`, 10000).catch(() => undefined);
        }
      }

      // Restore writable ownership/mode so the app UID can update res/config.json and later re-extract.
      const pkgDataDir = `/storage/emulated/0/Android/data/${packageName}`;
      const ownerOut = await this.shell(
        serial,
        `chmod -R ug+rwX ${shQuote(remoteBase)} 2>/dev/null || true; stat -c '%u:%g' ${shQuote(pkgDataDir)} 2>/dev/null || true`,
        15000
      ).catch(() => '');
      const owner = ownerOut.split('\n').map((s) => s.trim()).find((s) => /^\d+:\d+$/.test(s));
      if (owner) {
        await this.shell(
          serial,
          `su -c ${shQuote(`chown -R ${owner} ${shQuote(remoteBase)}`)} 2>/dev/null || true`,
          15000
        ).catch(() => undefined);
      }

      return { remotePath: remoteBase, fileCount: manifestEntries.length };
    } finally {
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  public async pullFile(serial: string, remotePath: string, localPath: string): Promise<void> {
    assertSafeRemotePath(remotePath);
    await fs.mkdir(path.dirname(localPath), { recursive: true });
    try {
      await this.exec(['-s', serial, 'pull', remotePath, localPath], 30000);
      return;
    } catch (directErr) {
      const tmpRemote = `/data/local/tmp/al2_pull_${Date.now()}`;
      const pkgMatch = remotePath.match(/\/Android\/data\/([^/]+)\//);
      const runAsPkg = pkgMatch && isValidAndroidAppId(pkgMatch[1]) ? pkgMatch[1] : undefined;
      const suCopy = () => this.shell(
        serial,
        `su -c ${shQuote(`cp ${shQuote(remotePath)} ${shQuote(tmpRemote)} && chmod 644 ${shQuote(tmpRemote)}`)}`,
        20000
      );
      try {
        if (runAsPkg) {
          await this.shell(serial, `run-as ${shQuote(runAsPkg)} cat ${shQuote(remotePath)} > ${shQuote(tmpRemote)}`, 20000)
            .catch(() => suCopy());
        } else {
          await suCopy();
        }
        await this.exec(['-s', serial, 'pull', tmpRemote, localPath], 30000);
      } catch {
        throw directErr;
      } finally {
        await this.shell(serial, `rm -f ${shQuote(tmpRemote)}`, 10000).catch(() => undefined);
      }
    }
  }

  public async dumpUiHierarchy(serial: string): Promise<{ xml: string; root: UiNodeInfo | null }> {
    const tmpRemote = `/data/local/tmp/al2_uidump_${Date.now()}.xml`;
    try {
      const out = await this.shell(serial, `uiautomator dump ${shQuote(tmpRemote)}`, 25000);
      if (/\bERROR\b/i.test(out) && !out.includes(tmpRemote)) {
        throw new Error(`uiautomator dump 失败: ${out}`);
      }
      const buf = await this.execBinary(['-s', serial, 'exec-out', 'cat', tmpRemote], 20000);
      const xml = buf.toString('utf8').trim();
      if (!xml.includes('<hierarchy') && !xml.includes('<node')) {
        throw new Error(`未能读取有效的控件树 XML（${out || '文件为空'}）。若页面处于动画中，请稍后重试。`);
      }
      return { xml, root: parseUiHierarchyXml(xml) };
    } finally {
      await this.shell(serial, `rm -f ${shQuote(tmpRemote)}`, 10000).catch(() => undefined);
    }
  }

  public async pushFile(serial: string, localPath: string, remotePath: string): Promise<void> {
    assertSafeRemotePath(remotePath);
    await this.exec(['-s', serial, 'push', localPath, remotePath], 30000);
    if (remotePath.includes('/Android/data/')) {
      await this.shell(serial, `chmod ug+rw ${shQuote(remotePath)} 2>/dev/null || true`, 5000).catch(() => undefined);
    }
  }

  public async tap(serial: string, x: number, y: number): Promise<void> {
    await this.shell(serial, `input tap ${Math.round(x)} ${Math.round(y)}`, 5000);
  }

  public async swipe(serial: string, x1: number, y1: number, x2: number, y2: number, durationMs = 220): Promise<void> {
    const dur = Math.max(30, Math.min(10000, Math.round(durationMs)));
    await this.shell(serial, `input swipe ${Math.round(x1)} ${Math.round(y1)} ${Math.round(x2)} ${Math.round(y2)} ${dur}`, Math.max(5000, dur + 3000));
  }

  public async keyEvent(serial: string, keyCode: number): Promise<void> {
    await this.shell(serial, `input keyevent ${Math.trunc(keyCode)}`, 5000);
  }

  public get activeLogcatSerial(): string | undefined {
    return this.logcatSerial;
  }

  public startLogcat(serial: string, onLine: (line: string) => void, onExit?: () => void): void {
    this.stopLogcat();
    this.logcatSerial = serial;
    const proc = spawn(
      this.getAdbPath(),
      [
        '-s',
        serial,
        'logcat',
        '-v',
        'time',
        'AutoLuaEngineClient:V',
        'AutoLuaEngineOnLocal:V',
        'StandaloneInstaller:V',
        'FloatControllerImp:V',
        'FloatWindow:V',
        'FloatLogDrawer:V',
        'ScriptLogStore:V',
        'AutoLuaScript:V',
        'UserInterfaceImp:V',
        'OcrServiceImp:V',
        'MnnOcrJni:V',
        'HttpServiceImp:V',
        'DebugServerImp:V',
        'DebugServiceImp:V',
        'RootProcessStarter:V',
        'SplashActivity:V',
        'HomeActivity:V',
        'AgentActivity:V',
        'ProjectActivity:V',
        'MainService:V',
        'AppServiceImp:V',
        'AndroidRuntime:E',
        '*:S',
      ],
      { windowsHide: true }
    );
    this.logcatProc = proc;
    let buf = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) onLine(line);
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      const text = chunk.trim();
      if (text) onLine(`[adb stderr] ${text}`);
    });
    proc.on('error', (err) => {
      onLine(`[adb error] ${err.message}`);
      if (this.logcatProc === proc) {
        this.logcatProc = undefined;
        this.logcatSerial = undefined;
        onExit?.();
      }
    });
    proc.on('close', () => {
      // Only the currently active logcat process may report exit; a process replaced by a newer
      // startLogcat()/stopLogcat() call must not clear state or fire the (stale) onExit callback.
      if (this.logcatProc === proc) {
        this.logcatProc = undefined;
        this.logcatSerial = undefined;
        onExit?.();
      }
    });
  }

  public stopLogcat(): void {
    if (this.logcatProc) {
      try {
        this.logcatProc.kill();
      } catch {
        // ignore
      }
      this.logcatProc = undefined;
      this.logcatSerial = undefined;
    }
  }
}
