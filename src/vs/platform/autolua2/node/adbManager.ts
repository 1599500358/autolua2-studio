/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { ChildProcessWithoutNullStreams, execFile, spawn } from 'child_process';
import * as fs from 'fs/promises';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { FULL_APP_PACKAGE, STANDALONE_PKG_PREFIX } from '../common/autolua2.js';
import { AdbDeviceInfo, RemoteProjectEntry } from '../common/autolua2TypesModel.js';
import { collectProjectFiles, computeProjectStamp } from './zip.js';

export { FULL_APP_PACKAGE, STANDALONE_PKG_PREFIX };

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
    const [model, rel, sdk, abi, size, density, pkgs, ip, su] = await Promise.all([
      this.shell(serial, 'getprop ro.product.model').catch(() => ''),
      this.shell(serial, 'getprop ro.build.version.release').catch(() => ''),
      this.shell(serial, 'getprop ro.build.version.sdk').catch(() => ''),
      this.shell(serial, 'getprop ro.product.cpu.abilist').catch(() => ''),
      this.shell(serial, 'wm size').catch(() => ''),
      this.shell(serial, 'wm density').catch(() => ''),
      this.shell(serial, 'pm list packages').catch(() => ''),
      this.shell(serial, 'ip route').catch(() => ''),
      this.shell(serial, 'which su').catch(() => ''),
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
    base.autoluaPackages = pkgs
      .split('\n')
      .map((l) => l.replace(/^package:/, '').trim())
      .filter((p) => p === FULL_APP_PACKAGE || p.startsWith(STANDALONE_PKG_PREFIX))
      .sort();
    return base;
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
    const out = await this.shell(serial, `pm path ${packageName} 2>/dev/null || true`, 10000);
    return out.split('\n').some((line) => line.trim().startsWith('package:'));
  }

  public async hasOverlayPermission(serial: string, packageName: string): Promise<boolean> {
    const out = await this.shell(serial, `appops get ${packageName} SYSTEM_ALERT_WINDOW 2>/dev/null || true`, 5000);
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
    const extra = options?.autoStartDebug ? ' --ez AUTO_START_DEBUG true' : '';
    return this.shell(
      serial,
      `am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${packageName}/com.autolua.autolua2.activity.SplashActivity${extra}`
    );
  }

  public async openStandaloneConfigUi(serial: string, packageName: string): Promise<string> {
    return this.shell(
      serial,
      `am start -n ${packageName}/com.autolua.autolua2.activity.SplashActivity --ez OPEN_UI_ONLY true`
    );
  }

  public async stopApp(serial: string, packageName: string): Promise<void> {
    if (packageName.startsWith(STANDALONE_PKG_PREFIX)) {
      await this.shell(
        serial,
        `su -c 'am start-foreground-service -n ${packageName}/com.autolua.autolua2.MainService -a com.autolua.autolua2.ACTION_EXIT_APP' 2>/dev/null || true`
      ).catch(() => undefined);
    }
    await this.shell(serial, `am force-stop ${packageName}`).catch(() => undefined);
  }

  public async grantCommonPermissions(serial: string, packageName: string): Promise<string[]> {
    const notes: string[] = [];
    try {
      await this.shell(serial, `appops set ${packageName} SYSTEM_ALERT_WINDOW allow`);
      notes.push('SYSTEM_ALERT_WINDOW: allow');
    } catch (e) {
      notes.push(`SYSTEM_ALERT_WINDOW 失败: ${(e as Error).message}`);
    }
    try {
      await this.shell(serial, `pm grant ${packageName} android.permission.POST_NOTIFICATIONS`);
      notes.push('POST_NOTIFICATIONS: granted');
    } catch {
      notes.push('POST_NOTIFICATIONS: 跳过（Android 12 及以下无需单独授予）');
    }
    return notes;
  }

  public async listRemoteProjects(serial: string): Promise<RemoteProjectEntry[]> {
    const results: RemoteProjectEntry[] = [];
    const info = await this.inspectDevice(serial);
    const packages = info.autoluaPackages ?? [];

    for (const pkg of packages) {
      if (pkg === FULL_APP_PACKAGE) {
        const base = `/storage/emulated/0/Android/data/${pkg}/files/project/projects`;
        const out = await this.shell(serial, `ls -1 "${base}" 2>/dev/null`).catch(() => '');
        for (const name of out.split('\n').map((s) => s.trim()).filter(Boolean)) {
          const vers = await this.shell(serial, `ls -1 "${base}/${name}" 2>/dev/null`).catch(() => '');
          for (const version of vers.split('\n').map((s) => s.trim()).filter(Boolean)) {
            results.push({
              packageName: pkg,
              kind: 'full',
              name,
              version,
              remotePath: `${base}/${name}/${version}`,
            });
          }
        }
      } else if (pkg.startsWith(STANDALONE_PKG_PREFIX)) {
        const base = `/storage/emulated/0/Android/data/${pkg}/files/standalone`;
        const out = await this.shell(serial, `ls -1 "${base}" 2>/dev/null`).catch(() => '');
        for (const name of out.split('\n').map((s) => s.trim()).filter(Boolean)) {
          const pkgJsonRaw = await this.shell(serial, `cat "${base}/${name}/package.json" 2>/dev/null`).catch(() => '');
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
    }
    return results;
  }

  /**
   * Pushes a project directly via ADB:
   * - Full app: /storage/emulated/0/Android/data/com.autolua.autolua2/files/project/projects/<name>/<version>/ + updates configure.json
   * - Standalone app: /storage/emulated/0/Android/data/<pkg>/files/standalone/<name>/ (preserves existing res/config.json by default!)
   */
  public async deployProjectDirect(options: {
    serial: string;
    packageName: string;
    localRoot: string;
    projectName: string;
    projectVersion: string;
    excludePatterns: string[];
    preserveConfig?: boolean;
  }): Promise<{ remotePath: string; fileCount: number }> {
    const {
      serial,
      packageName,
      localRoot,
      projectName,
      projectVersion,
      excludePatterns,
      preserveConfig = true,
    } = options;
    const isStandalone = packageName.startsWith(STANDALONE_PKG_PREFIX);
    const safeName = projectName.replace(/[/\\:*?"<>|]+/g, '_').trim() || 'standalone';
    const remoteBase = isStandalone
      ? `/storage/emulated/0/Android/data/${packageName}/files/standalone/${safeName}`
      : `/storage/emulated/0/Android/data/${packageName}/files/project/projects/${projectName}/${projectVersion}`;

    const files = await collectProjectFiles(localRoot, excludePatterns);
    const existingCfg = preserveConfig
      ? await this.shell(serial, `cat "${remoteBase}/res/config.json" 2>/dev/null`).catch(() => '')
      : '';

    const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autolua2-stage-'));
    try {
      for (const rel of files) {
        if (preserveConfig && existingCfg.length > 0 && rel === 'res/config.json') {
          continue;
        }
        const dst = path.join(stageDir, ...rel.split('/'));
        await fs.mkdir(path.dirname(dst), { recursive: true });
        await fs.copyFile(path.join(localRoot, ...rel.split('/')), dst);
      }

      if (isStandalone) {
        const stamp = await computeProjectStamp(localRoot, projectName, projectVersion, files);
        await fs.writeFile(path.join(stageDir, 'standalone_build_stamp.txt'), stamp, 'utf8');
      }

      await this.shell(serial, `rm -rf "${remoteBase}/src" "${remoteBase}/ui" && mkdir -p "${remoteBase}"`);
      // Push staged directory contents (`/.` copies contents into remoteBase).
      await this.exec(['-s', serial, 'push', `${stageDir}${path.sep}.`, `${remoteBase}/`], 120000);

      if (!isStandalone) {
        const cfgFile = `/storage/emulated/0/Android/data/${packageName}/files/project/configure.json`;
        const raw = await this.shell(serial, `cat "${cfgFile}" 2>/dev/null`).catch(() => '');
        let list: Array<{ name: string; version: string | null }> = [];
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) list = parsed;
        } catch {
          list = [];
        }
        const found = list.find((item) => item.name === projectName);
        if (found) found.version = projectVersion;
        else list.push({ name: projectName, version: projectVersion });

        const tmpCfg = path.join(stageDir, 'configure.json');
        await fs.writeFile(tmpCfg, JSON.stringify(list), 'utf8');
        await this.exec(['-s', serial, 'push', tmpCfg, cfgFile], 15000);
      }

      return { remotePath: remoteBase, fileCount: files.length };
    } finally {
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  public async pullFile(serial: string, remotePath: string, localPath: string): Promise<void> {
    await fs.mkdir(path.dirname(localPath), { recursive: true });
    await this.exec(['-s', serial, 'pull', remotePath, localPath], 30000);
  }

  public async pushFile(serial: string, localPath: string, remotePath: string): Promise<void> {
    await this.exec(['-s', serial, 'push', localPath, remotePath], 30000);
  }

  public async tap(serial: string, x: number, y: number): Promise<void> {
    await this.shell(serial, `input tap ${Math.round(x)} ${Math.round(y)}`, 5000);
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
        'HttpServiceImp:V',
        'DebugServerImp:V',
        'DebugServiceImp:V',
        'RootProcessStarter:V',
        'SplashActivity:V',
        'ProjectActivity:V',
        'MainService:V',
        'ProjectManagerImp:V',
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
    proc.on('close', () => {
      if (this.logcatProc === proc) {
        this.logcatProc = undefined;
        this.logcatSerial = undefined;
      }
      onExit?.();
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
