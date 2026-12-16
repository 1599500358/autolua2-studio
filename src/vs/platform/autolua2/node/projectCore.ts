/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as fs from 'fs/promises';
import * as path from 'path';
import {
  AutoLuaPackageJson,
  AutoLuaProject,
  ProjectTemplateKind,
  ProjectValidationIssue,
} from '../common/autolua2TypesModel.js';
import { MAX_KIT_FRAME_SIZE, MAX_WORKER_RX_FRAME_SIZE } from './framing.js';
import { collectProjectFiles, packageProjectToZip } from './zip.js';
import { buildProjectTemplate } from '../common/templates.js';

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
    const full = path.join(rootPath, ...file.relativePath.split('/'));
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

  if (!(await isFile(pkgPath))) {
    issues.push({ severity: 'error', file: 'package.json', message: '缺少必需文件 package.json' });
  } else {
    try {
      const parsed = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as AutoLuaPackageJson;
      if (typeof parsed.name !== 'string' || !parsed.name.trim()) {
        issues.push({
          severity: 'error',
          file: 'package.json',
          message: 'package.json 的 name 字段缺失或为空（手机端 ProjectManagerImp 会因此空指针崩溃）',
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
        issues.push({ severity: 'warning', file: 'package.json', message: '未填写 version，手机端将默认使用 v1.0' });
      }
      if (!parsed.description) {
        issues.push({ severity: 'warning', file: 'package.json', message: '建议填写 description 以便在项目列表中识别' });
      }
    } catch (e) {
      issues.push({
        severity: 'error',
        file: 'package.json',
        message: `package.json 不是合法 JSON: ${(e as Error).message}`,
      });
    }
  }

  const requiredFiles = ['src/init.lua', 'src/main.lua'];
  for (const rel of requiredFiles) {
    if (!(await isFile(path.join(rootPath, ...rel.split('/'))))) {
      issues.push({ severity: 'error', file: rel, message: `缺少必需入口文件 ${rel}` });
    }
  }

  for (const rel of ['ui/init.lua', 'ui/main.lua']) {
    if (!(await isFile(path.join(rootPath, ...rel.split('/'))))) {
      issues.push({
        severity: 'warning',
        file: rel,
        message: `缺少 ${rel}（完整版 App 打开项目配置页或 showUI 弹窗需要该文件）`,
      });
    }
  }

  const files = await collectProjectFiles(rootPath, excludePatterns);
  for (const rel of files) {
    const stat = await fs.stat(path.join(rootPath, ...rel.split('/')));
    if (stat.size > MAX_WORKER_RX_FRAME_SIZE - 1024) {
      issues.push({
        severity: 'warning',
        file: rel,
        message: `单文件体积为 ${(stat.size / 1024 / 1024).toFixed(2)} MiB，接近/超过 C++ DebugService 2 MiB 帧上限，远程动态拉取可能失败（建议打包下发）。`,
      });
    }
  }

  const packaged = await packageProjectToZip(rootPath, excludePatterns, name, version);
  if (packaged.buffer.length > MAX_KIT_FRAME_SIZE) {
    issues.push({
      severity: 'warning',
      message: `打包后的 ZIP 为 ${(packaged.buffer.length / 1024 / 1024).toFixed(2)} MiB，超过 HTTP 调试接口上限 10 MiB，请改用 ADB 直接推送。`,
    });
  }

  return { issues, zipSize: packaged.buffer.length, fileCount: packaged.files.length };
}

export function toStandalonePackageId(projectName: string): string {
  const cleaned = projectName
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return 'com.autolua.standalone.app';
  return `com.autolua.standalone.${/^[0-9]/.test(cleaned) ? `p_${cleaned}` : cleaned}`;
}
