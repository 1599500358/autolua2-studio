/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as fs from 'fs/promises';
import * as path from 'path';
import {
  ANDROID_APP_ID_REGEX,
  resolveProjectPackageId,
  toStandalonePackageId,
} from '../common/autolua2.js';
import {
  AutoLuaPackageJson,
  AutoLuaProject,
  ProjectTemplateKind,
  ProjectValidationIssue,
} from '../common/autolua2TypesModel.js';
import { MAX_SERVED_FILE_BYTES } from './debugClient.js';
import { MAX_WORKER_RX_FRAME_SIZE } from './framing.js';
import { resolveInside } from './shellUtil.js';
import { collectProjectFiles, packageProjectToZip } from './zip.js';
import { buildProjectTemplate } from '../common/templates.js';

export { resolveProjectPackageId, toStandalonePackageId };

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

export async function isAutoLuaProjectDir(dirPath: string): Promise<boolean> {
  const pkgPath = path.join(dirPath, 'package.json');
  if (!(await isFile(pkgPath))) return false;
  const hasMain = await isFile(path.join(dirPath, 'src', 'main.lua'));
  const hasInit = await isFile(path.join(dirPath, 'src', 'init.lua'));
  const hasUi = await isFile(path.join(dirPath, 'ui', 'main.lua'));
  if (hasMain || hasInit || hasUi) return true;
  try {
    const parsed = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
    return typeof parsed.mainEntry === 'string' || typeof parsed.uiEntry === 'string';
  } catch {
    return false;
  }
}

export async function loadProjectFromDir(
  dirPath: string,
  source: 'workspace' | 'external'
): Promise<AutoLuaProject | undefined> {
  const rootPath = path.resolve(dirPath);
  const pkgPath = path.join(rootPath, 'package.json');
  if (!(await isFile(pkgPath))) return undefined;

  let pkg: AutoLuaPackageJson;
  try {
    pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as AutoLuaPackageJson;
  } catch {
    pkg = { name: path.basename(rootPath), version: '0.0.0', description: 'package.json 解析失败' };
  }

  const [hasInitLua, hasMainLua, hasUiInit, hasUiMain, hasConfigJson] = await Promise.all([
    isFile(path.join(rootPath, 'src', 'init.lua')),
    isFile(path.join(rootPath, 'src', 'main.lua')),
    isFile(path.join(rootPath, 'ui', 'init.lua')),
    isFile(path.join(rootPath, 'ui', 'main.lua')),
    isFile(path.join(rootPath, 'res', 'config.json')),
  ]);

  const name = typeof pkg.name === 'string' && pkg.name.trim() ? pkg.name.trim() : path.basename(rootPath);
  const version = typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : 'v1.0';
  const description = typeof pkg.description === 'string' ? pkg.description.trim() : '';

  return {
    id: rootPath.toLowerCase(),
    rootPath,
    name,
    version,
    description,
    source,
    hasInitLua,
    hasMainLua,
    hasUiInit,
    hasUiMain,
    hasConfigJson,
    packageJson: pkg,
  };
}

export async function discoverProjectsUnder(rootDir: string, maxDepth = 2): Promise<string[]> {
  const found: string[] = [];
  const skip = new Set(['node_modules', '.git', 'dist', 'build', 'app', 'engine', '.gradle', 'out']);

  async function walk(dir: string, depth: number): Promise<void> {
    if (await isAutoLuaProjectDir(dir)) {
      found.push(path.resolve(dir));
      return;
    }
    if (depth >= maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || skip.has(entry.name) || entry.name.startsWith('.')) continue;
      await walk(path.join(dir, entry.name), depth + 1);
    }
  }

  await walk(rootDir, 0);
  return found;
}

export async function createProjectOnDisk(
  targetDir: string,
  kind: ProjectTemplateKind,
  name: string,
  version = '1.0.0',
  description = '',
  luaTypesContent?: string
): Promise<string> {
  const rootPath = path.resolve(targetDir);
  await fs.mkdir(rootPath, { recursive: true });
  const files = buildProjectTemplate(kind, name, version, description);
  for (const file of files) {
    const full = resolveInside(rootPath, path.join(...file.relativePath.split('/')));
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, file.content, 'utf8');
  }
  await fs.mkdir(path.join(rootPath, 'src', 'libs'), { recursive: true });
  if (luaTypesContent) {
    const typesDir = path.join(rootPath, 'types');
    await fs.mkdir(typesDir, { recursive: true });
    await fs.writeFile(path.join(typesDir, 'autolua2.d.lua'), luaTypesContent, 'utf8');
  }
  return rootPath;
}

export function bumpPatchVersion(version: string): string {
  const match = version.match(/^([vV]?)(\d+)\.(\d+)(?:\.(\d+))?(.*)$/);
  if (!match) {
    return `${version}.1`;
  }
  const [, prefix, major, minor, patch, suffix] = match;
  const nextPatch = (patch !== undefined ? Number.parseInt(patch, 10) : 0) + 1;
  return `${prefix}${major}.${minor}.${nextPatch}${suffix}`;
}

export async function validateProject(
  rootPath: string,
  excludePatterns: string[]
): Promise<{ issues: ProjectValidationIssue[]; zipSize: number; fileCount: number }> {
  const issues: ProjectValidationIssue[] = [];
  const pkgPath = path.join(rootPath, 'package.json');
  let name = 'standalone';
  let version = '1.0.0';
  let parsedPkg: AutoLuaPackageJson | undefined;

  if (!(await isFile(pkgPath))) {
    issues.push({ severity: 'error', file: 'package.json', message: '缺少必需文件 package.json' });
  } else {
    try {
      const parsed = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as AutoLuaPackageJson;
      parsedPkg = parsed;
      if (typeof parsed.name !== 'string' || !parsed.name.trim()) {
        issues.push({
          severity: 'error',
          file: 'package.json',
          message: 'package.json 的 name 字段缺失或为空',
        });
      } else {
        name = parsed.name.trim();
        if (/[\\/:*?"<>|\r\n]/.test(name)) {
          issues.push({ severity: 'error', file: 'package.json', message: `项目名包含非法路径字符: ${name}` });
        }
      }
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        version = parsed.version.trim();
      } else {
        issues.push({ severity: 'warning', file: 'package.json', message: '未填写 version，打包时将默认使用 1.0.0' });
      }
      if (!parsed.description) {
        issues.push({ severity: 'warning', file: 'package.json', message: '建议填写 description 以便在项目列表和独立 App 关于页中展示' });
      }
      const appId = parsed.android?.applicationId?.trim();
      if (appId && !ANDROID_APP_ID_REGEX.test(appId)) {
        issues.push({
          severity: 'error',
          file: 'package.json',
          message: `android.applicationId 格式无效: "${appId}"（需为合法的反向域名，如 com.example.myapp）`,
        });
      }
      const vc = parsed.android?.versionCode;
      if (vc !== undefined && (typeof vc !== 'number' || !Number.isInteger(vc) || vc < 1)) {
        issues.push({
          severity: 'error',
          file: 'package.json',
          message: `android.versionCode 必须是正整数（当前: ${String(vc)}）`,
        });
      }
      const brandChecks: Array<[string, string | undefined]> = [
        ['android.icon', parsed.android?.icon],
        ['android.splash', parsed.android?.splash],
        ['float.icon', parsed.float?.icon],
      ];
      for (const [label, spec] of brandChecks) {
        const trimmed = spec?.trim();
        if (!trimmed) continue;
        const target = path.isAbsolute(trimmed) ? trimmed : path.join(rootPath, ...trimmed.replace(/\\/g, '/').replace(/^\.\//, '').split('/'));
        if (!(await isFile(target))) {
          issues.push({
            severity: 'warning',
            file: trimmed,
            message: `${label} 指向的图片资源不存在: ${trimmed}`,
          });
        }
      }
    } catch (e) {
      issues.push({
        severity: 'error',
        file: 'package.json',
        message: `package.json 不是合法 JSON: ${(e as Error).message}`,
      });
    }
  }

  const normRel = (p: string) => p.replace(/\\/g, '/').trim().replace(/^\.\//, '');
  const mainEntry = normRel(parsedPkg?.mainEntry?.trim() || 'src/main.lua');
  if (!(await isFile(path.join(rootPath, ...mainEntry.split('/'))))) {
    issues.push({ severity: 'error', file: mainEntry, message: `缺少必需主入口文件 ${mainEntry}` });
  }
  const hasExplicitInit = parsedPkg ? Object.prototype.hasOwnProperty.call(parsedPkg, 'initEntry') : false;
  const initEntry = hasExplicitInit ? normRel(parsedPkg?.initEntry ?? '') : 'src/init.lua';
  if (initEntry && !(await isFile(path.join(rootPath, ...initEntry.split('/'))))) {
    issues.push({
      severity: hasExplicitInit ? 'error' : 'warning',
      file: initEntry,
      message: `未找到初始化入口 ${initEntry}（如不需要可将 initEntry 设为空字符串 ""）`,
    });
  }

  const uiEntry = normRel(parsedPkg?.uiEntry?.trim() || 'ui/main.lua');
  if (!(await isFile(path.join(rootPath, ...uiEntry.split('/'))))) {
    issues.push({
      severity: 'warning',
      file: uiEntry,
      message: `缺少 ${uiEntry}（独立 App 首页配置界面或 UI:openProjectUi 弹窗将显示空状态）`,
    });
  }

  const files = await collectProjectFiles(rootPath, excludePatterns);
  for (const rel of files) {
    const stat = await fs.stat(path.join(rootPath, ...rel.split('/')));
    if (stat.size > MAX_SERVED_FILE_BYTES) {
      issues.push({
        severity: 'warning',
        file: rel,
        message: `单文件体积为 ${(stat.size / 1024 / 1024).toFixed(2)} MiB，超过调试协议可传输上限 ${(MAX_SERVED_FILE_BYTES / 1024 / 1024).toFixed(2)} MiB（C++ DebugService 帧上限 ${(MAX_WORKER_RX_FRAME_SIZE / 1024 / 1024).toFixed(0)} MiB），远程动态拉取将失败（建议打包独立 APK）。`,
      });
    }
  }

  const packaged = await packageProjectToZip(rootPath, excludePatterns, name, version);

  return { issues, zipSize: packaged.buffer.length, fileCount: packaged.files.length };
}
