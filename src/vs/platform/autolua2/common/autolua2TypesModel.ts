/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
export enum AleState {
  Idle = 0,
  Starting = 1,
  Running = 2,
  Stopping = 3,
  Pausing = 4,
  Paused = 5,
  Resuming = 6,
}

export function formatAleState(state: AleState): string {
  switch (state) {
    case AleState.Idle:
      return '空闲 (IDLE)';
    case AleState.Starting:
      return '启动中';
    case AleState.Running:
      return '运行中';
    case AleState.Stopping:
      return '停止中';
    case AleState.Pausing:
      return '暂停中';
    case AleState.Paused:
      return '已暂停';
    case AleState.Resuming:
      return '恢复中';
    default:
      return `未知(${state})`;
  }
}

export interface AutoLuaPackageJson {
  name: string;
  version?: string;
  description?: string;
  uiEntry?: string;
  preloadEntry?: string;
  mainEntry?: string;
  [key: string]: unknown;
}

export interface AutoLuaProject {
  id: string;
  rootPath: string;
  name: string;
  version: string;
  description: string;
  source: 'workspace' | 'external';
  hasInitLua: boolean;
  hasMainLua: boolean;
  hasUiInit: boolean;
  hasUiMain: boolean;
  hasConfigJson: boolean;
  packageJson: AutoLuaPackageJson;
}

export interface ProjectValidationIssue {
  severity: 'error' | 'warning';
  message: string;
  file?: string;
}

export type DeviceOrigin = 'saved' | 'discovered' | 'adb';

export interface SavedDeviceConfig {
  id: string;
  name: string;
  host: string;
  port: number;
  token: string;
  adbSerial?: string;
  createdAt: number;
}

export interface AdbDeviceInfo {
  serial: string;
  state: 'device' | 'offline' | 'unauthorized' | 'unknown';
  model?: string;
  product?: string;
  device?: string;
  transportId?: string;
  androidVersion?: string;
  sdkInt?: number;
  resolution?: string;
  density?: number;
  abiList?: string;
  ipAddress?: string;
  autoluaPackages?: string[];
  hasRoot?: boolean;
}

export interface ManagedDevice {
  id: string;
  name: string;
  origin: DeviceOrigin;
  host?: string;
  port: number;
  token: string;
  adbSerial?: string;
  adbInfo?: AdbDeviceInfo;
  connected: boolean;
  uiDebugConnected: boolean;
  workerState: AleState;
  forwardedLocalPort?: number;
  lastError?: string;
  discoveredAt?: number;
}

export interface LogEntry {
  source: string;
  message: string;
  line: number;
  level: number;
  timestamp: number;
  isError?: boolean;
}

export interface RemoteProjectEntry {
  packageName: string;
  kind: 'full' | 'standalone';
  name: string;
  version: string;
  remotePath: string;
}

export type ProjectTemplateKind = 'blank' | 'mln-ui' | 'lazyman';
