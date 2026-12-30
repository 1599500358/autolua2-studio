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

export type StandaloneLaunchMode = 'showUiThenRun' | 'runDirectly' | 'showUiAndRun';

export interface AutoLuaAndroidConfig {
  appName?: string;
  applicationId?: string;
  versionCode?: number;
  icon?: string;
  splash?: string;
  abis?: string[];
  includeOcr?: boolean;
  launchMode?: StandaloneLaunchMode;
  preserveConfigPaths?: string[];
}

export interface AutoLuaFloatConfig {
  icon?: string;
  dockSide?: 'left' | 'right';
  yRatio?: number;
  autoHideMs?: number;
  idleAlpha?: number;
  hudEnabled?: boolean;
  volumeKeyAction?: 'none' | 'toggleRun' | 'pauseResume' | 'toggleFloat';
}

export interface AutoLuaBuildConfig {
  bytecode?: boolean;
  encrypt?: boolean;
  keystoreProfile?: string;
}

export interface AutoLuaPackageJson {
  name: string;
  version?: string;
  description?: string;
  initEntry?: string;
  uiEntry?: string;
  preloadEntry?: string;
  mainEntry?: string;
  android?: AutoLuaAndroidConfig;
  float?: AutoLuaFloatConfig;
  build?: AutoLuaBuildConfig;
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

export interface StandalonePackageMeta {
  packageName: string;
  projectName?: string;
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
  standalonePackages?: StandalonePackageMeta[];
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
  /**
   * True for devices found via the unauthenticated UDP LAN broadcast: any host on the network
   * can answer the discovery probe, so the UI should warn before connecting / sending the token.
   */
  unverified?: boolean;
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
  kind: 'standalone';
  name: string;
  version: string;
  remotePath: string;
}

export interface UiNodeBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface UiNodeInfo {
  index: number;
  text: string;
  contentDesc: string;
  resourceId: string;
  className: string;
  packageName: string;
  bounds: UiNodeBounds;
  clickable: boolean;
  enabled: boolean;
  checked: boolean;
  scrollable: boolean;
  focusable: boolean;
  children: UiNodeInfo[];
}

export type ProjectTemplateKind = 'blank' | 'mln-ui' | 'lazyman';
