/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export interface HsvColor {
  h: number; // 0..360
  s: number; // 0..100
  v: number; // 0..100
}

export interface Rect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export type AnchorKind = 'L' | 'C' | 'R';

export interface ColorPoint {
  id: string;
  x: number;
  y: number;
  hex: string; // bare 6-digit uppercase RRGGBB
  cast?: string; // optional bare 6-digit SRSGSB (e.g. "101010")
  alts?: string; // optional extra '|RRGGBB' or '|RRGGBB-SRSGSB'
  negate?: boolean; // '!' prefix
  enabled: boolean;
  anchor?: AnchorKind; // ScriptGraphicHelper anchor column (L/C/R)
  devWidth?: number; // screenshot width when picked (for AnchorsCompareColor)
  devHeight?: number; // screenshot height when picked (for AnchorsCompareColor)
}

/**
 * Matches FindOrder in engine/src/main/cpp/3rd/autolua_vision/src/vision_util.h:40-49
 */
export enum FindOrder {
  UP_DOWN_LEFT_RIGHT = 0,
  UP_DOWN_RIGHT_LEFT = 1, // engine default when omitted
  DOWN_UP_LEFT_RIGHT = 2,
  DOWN_UP_RIGHT_LEFT = 3,
  LEFT_RIGHT_UP_DOWN = 4, // standard row-major top-left
  LEFT_RIGHT_DOWN_UP = 5,
  RIGHT_LEFT_UP_DOWN = 6,
  RIGHT_LEFT_DOWN_UP = 7,
}

export const FIND_ORDER_OPTIONS: Array<{ value: FindOrder; constName: string; label: string }> = [
  { value: FindOrder.LEFT_RIGHT_UP_DOWN, constName: 'FindOrder.LEFT_RIGHT_UP_DOWN', label: '4 - 从左到右、从上到下 (常用)' },
  { value: FindOrder.UP_DOWN_RIGHT_LEFT, constName: 'FindOrder.UP_DOWN_RIGHT_LEFT', label: '1 - 从上到下、从右到左 (引擎默认)' },
  { value: FindOrder.UP_DOWN_LEFT_RIGHT, constName: 'FindOrder.UP_DOWN_LEFT_RIGHT', label: '0 - 从上到下、从左到右' },
  { value: FindOrder.DOWN_UP_LEFT_RIGHT, constName: 'FindOrder.DOWN_UP_LEFT_RIGHT', label: '2 - 从下到上、从左到右' },
  { value: FindOrder.DOWN_UP_RIGHT_LEFT, constName: 'FindOrder.DOWN_UP_RIGHT_LEFT', label: '3 - 从下到上、从右到左' },
  { value: FindOrder.LEFT_RIGHT_DOWN_UP, constName: 'FindOrder.LEFT_RIGHT_DOWN_UP', label: '5 - 从左到右、从下到上' },
  { value: FindOrder.RIGHT_LEFT_UP_DOWN, constName: 'FindOrder.RIGHT_LEFT_UP_DOWN', label: '6 - 从右到左、从上到下' },
  { value: FindOrder.RIGHT_LEFT_DOWN_UP, constName: 'FindOrder.RIGHT_LEFT_DOWN_UP', label: '7 - 从右到左、从下到上' },
];

export type CodeFormat =
  | 'autolua2-findFeature'
  | 'autolua2-findFeature-tap'
  | 'autolua2-isFeature'
  | 'autolua2-findColor'
  | 'autolua2-isColor'
  | 'autolua2-getColorCount'
  | 'lazyman-table'
  | 'autolua2-ocr'
  | 'autolua2-ocr-line'
  | 'autolua2-findImage'
  | 'sgh-cmpcolor'
  | 'sgh-dm-find'
  | 'sgh-aj-find'
  | 'sgh-aj-cmp'
  | 'sgh-cd-find'
  | 'sgh-cd-cmp'
  | 'sgh-autojs-find'
  | 'sgh-ec-find'
  | 'sgh-diy'
  | 'sgh-anchors-cmp'
  | 'sgh-anchors-str'
  | 'coords-only'
  | 'custom';

/**
 * Matches ScriptGraphicHelper's diyFormat.json (_DiyFormat.cs).
 */
export interface SghDiyFormatConfig {
  colorMode: 0 | 1; // 0: 字符串找色, 1: 字符串比色
  startPoint: boolean; // 是否在找色首点前输出 0|0|
  parentSplit: string; // 点之间的分隔符
  childSplit: string; // 坐标与颜色之间的分隔符
  bgr: boolean; // 是否使用 BGR (BBGGRR) 通道顺序
  colorPrefix: string; // 颜色前缀（如 "", "0x", "#"）
  range: -1 | 0 | 1 | 2; // 范围位置：-1 不输出, 0 前置, 1/2 后置
  point: -1 | 0 | 1 | 2; // 返回坐标占位 x,y 位置：-1 不输出, 0 前置, 1/2 后置
  prefix: string; // 整体前缀
  suffix: string; // 整体后缀
}

export const DEFAULT_SGH_DIY_FORMAT: SghDiyFormatConfig = {
  colorMode: 0,
  startPoint: false,
  parentSplit: ',',
  childSplit: '|',
  bgr: false,
  colorPrefix: '',
  range: 0,
  point: -1,
  prefix: '',
  suffix: '',
};

export interface ColorAssistantPrefs {
  sim: number;
  format: CodeFormat;
  showOffsetColumn: boolean;
  brushMode: 0 | 1; // 0: 颜色列表着色, 1: 勾选列表着色
  allOffset: string; // 6-digit uppercase RRGGBB ("000000" means none)
  autoRangePad: number; // default 25 (matches SGH GetRange)
  autoGenerate: boolean;
  showPoints: boolean;
  rightPanelWidth: number;
  diyFormat: SghDiyFormatConfig;
}

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8ClampedArray | Uint8Array;
}

export interface PointMatchDetail {
  pointId: string;
  dx: number;
  dy: number;
  x: number;
  y: number;
  expected: string;
  actualHex: string;
  delta: number;
  outOfBounds: boolean;
}

export interface FeatureMatchResult {
  found: boolean;
  x: number;
  y: number;
  totalDelta: number;
  maxAllowedDelta: number;
  elapsedMs: number;
  points: PointMatchDetail[];
  allHits?: Array<{ x: number; y: number; totalDelta: number }>;
}

export interface SavedFeatureEntry {
  id: string;
  name: string;
  rect: Rect;
  points: ColorPoint[];
  sim: number;
  order: FindOrder;
  defaultCast: string;
  format: CodeFormat;
  imageWidth: number;
  imageHeight: number;
  updatedAt: number;
}
