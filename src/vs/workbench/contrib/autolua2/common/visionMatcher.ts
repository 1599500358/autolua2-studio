/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Exact TypeScript port of autolua_vision C++ semantics:
//   - engine/src/main/cpp/3rd/autolua_vision/src/vision_color.cc & vision_color.h
//   - engine/src/main/cpp/3rd/autolua_vision/src/vision_feature.cc
//   - engine/src/main/cpp/3rd/autolua_vision/src/vision_util.h
//   - engine/src/main/cpp/3rd/autolua_vision/src/lua_vision.cc
//
// Key verified invariants:
//   - Pixel buffer is RGBA8888; all hex strings / integers are RGB ("RRGGBB").
//   - Similarity `sim` is in [0.0, 1.0]; MAX_COLOR_SHIFT = 765 (255 * 3).
//   - Coordinates for find*/is*/getColorCount are 0-based inclusive: 0 <= x1 <= x2 < width.
//   - findFeature threshold = Math.floor((1 - sim) * 765 * feature.count).
//   - isFeature engine quirk = Math.floor((1 - sim) * 255 * feature.count) (3x stricter!).
//   - Out-of-bounds offset pixel adds MAX_COLOR_SHIFT (765) to error sum.

import {
  AnchorKind,
  ColorPoint,
  FeatureMatchResult,
  FindOrder,
  HsvColor,
  PointMatchDetail,
  Rect,
  RgbColor,
  RgbaImage,
} from './visionTypes.js';

export const MAX_COLOR_SHIFT = 255 * 3; // 765

export function normalizeHex(hex: string): string {
  const cleaned = hex.trim().replace(/^(0x|#)/i, '').toUpperCase();
  if (/^[0-9A-F]{6}$/.test(cleaned)) return cleaned;
  return '000000';
}

export function isValidHex6(hex: string): boolean {
  return /^[0-9a-fA-F]{6}$/.test(hex.trim());
}

export function hexToRgb(hex: string): RgbColor {
  const h = normalizeHex(hex);
  const n = Number.parseInt(h, 16);
  return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff };
}

export function rgbToHex(r: number, g: number, b: number): string {
  const to2 = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0').toUpperCase();
  return `${to2(r)}${to2(g)}${to2(b)}`;
}

export function rgbToHsv(r: number, g: number, b: number): HsvColor {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : (d / max) * 100;
  const v = max * 100;
  return { h: Math.round(h), s: Math.round(s), v: Math.round(v) };
}

export type ColorItemKind = 'ALONE' | 'COLOR_GAMUT' | 'NOT' | 'COLOR_GAMUT_NOT';

export interface ColorItem {
  kind: ColorItemKind;
  r: number;
  g: number;
  b: number;
  sr: number;
  sg: number;
  sb: number;
  raw: string;
}

export interface ParsedFeaturePoint {
  x: number;
  y: number;
  items: ColorItem[];
  rawColor: string;
}

export function parseColorDescribe(desc: string | number): ColorItem[] {
  if (typeof desc === 'number') {
    const n = desc >>> 0;
    return [
      {
        kind: 'ALONE',
        r: (n >> 16) & 0xff,
        g: (n >> 8) & 0xff,
        b: n & 0xff,
        sr: 0,
        sg: 0,
        sb: 0,
        raw: rgbToHex((n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff),
      },
    ];
  }
  const items: ColorItem[] = [];
  const parts = desc.trim().split('|');
  for (const part of parts) {
    if (!part) continue;
    const match = part.match(/^(!?)([0-9a-fA-F]{6})(?:-([0-9a-fA-F]{6}))?$/);
    if (!match) {
      throw new Error(`无效的颜色表达式: "${part}"（必须为 6 位十六进制 RRGGBB，不带 # 或 0x）`);
    }
    const [, bang, baseHex, castHex] = match;
    const base = hexToRgb(baseHex);
    const cast = castHex ? hexToRgb(castHex) : { r: 0, g: 0, b: 0 };
    let kind: ColorItemKind = 'ALONE';
    if (bang && castHex) kind = 'COLOR_GAMUT_NOT';
    else if (bang) kind = 'NOT';
    else if (castHex) kind = 'COLOR_GAMUT';
    items.push({ kind, r: base.r, g: base.g, b: base.b, sr: cast.r, sg: cast.g, sb: cast.b, raw: part.toUpperCase() });
  }
  if (items.length === 0) {
    throw new Error('颜色表达式为空');
  }
  return items;
}

export function parseFeatureString(feature: string): ParsedFeaturePoint[] {
  const result: ParsedFeaturePoint[] = [];
  const segments = feature.split(',');
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    const firstBar = seg.indexOf('|');
    const secondBar = firstBar >= 0 ? seg.indexOf('|', firstBar + 1) : -1;
    if (firstBar < 0 || secondBar < 0) {
      throw new Error(`无效的特征点片段: "${seg}"（格式应为 x|y|RRGGBB）`);
    }
    const x = Number.parseInt(seg.slice(0, firstBar), 10);
    const y = Number.parseInt(seg.slice(firstBar + 1, secondBar), 10);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error(`特征点坐标无效: "${seg}"`);
    }
    const rawColor = seg.slice(secondBar + 1);
    const items = parseColorDescribe(rawColor);
    result.push({ x, y, items, rawColor });
  }
  if (result.length === 0) {
    throw new Error('特征串为空');
  }
  return result;
}

export function colorItemError(
  pr: number,
  pg: number,
  pb: number,
  item: ColorItem,
  emulateEngineNotBug = true
): number {
  const dr = Math.abs(pr - item.r);
  const dg = Math.abs(pg - item.g);
  const db = Math.abs(pb - item.b);
  switch (item.kind) {
    case 'ALONE':
      return dr + dg + db;
    case 'COLOR_GAMUT':
      return Math.max(0, dr - item.sr) + Math.max(0, dg - item.sg) + Math.max(0, db - item.sb);
    case 'NOT':
      // autolua_vision vision_color.h:78-80 computes same shift sum as ALONE (engine bug!).
      return emulateEngineNotBug ? dr + dg + db : Math.max(0, MAX_COLOR_SHIFT - (dr + dg + db));
    case 'COLOR_GAMUT_NOT':
      return Math.max(0, item.sr - dr) + Math.max(0, item.sg - dg) + Math.max(0, item.sb - db);
  }
}

export function colorDescribeError(
  pr: number,
  pg: number,
  pb: number,
  items: ColorItem[],
  emulateEngineNotBug = true
): number {
  let best = MAX_COLOR_SHIFT;
  for (let i = 0; i < items.length; i++) {
    const err = colorItemError(pr, pg, pb, items[i], emulateEngineNotBug);
    if (err === 0) return 0;
    if (err < best) best = err;
  }
  return best;
}

export function clampRect(rect: Rect, width: number, height: number): Rect {
  const maxX = Math.max(0, width - 1);
  const maxY = Math.max(0, height - 1);
  const x1 = Math.max(0, Math.min(maxX, Math.round(Math.min(rect.x1, rect.x2))));
  const y1 = Math.max(0, Math.min(maxY, Math.round(Math.min(rect.y1, rect.y2))));
  const x2 = Math.max(0, Math.min(maxX, Math.round(Math.max(rect.x1, rect.x2))));
  const y2 = Math.max(0, Math.min(maxY, Math.round(Math.max(rect.y1, rect.y2))));
  return { x1, y1, x2, y2 };
}

function iterateRect(rect: Rect, order: FindOrder, visitor: (x: number, y: number) => boolean): void {
  const { x1, y1, x2, y2 } = rect;
  switch (order) {
    case FindOrder.UP_DOWN_LEFT_RIGHT:
      for (let x = x1; x <= x2; x++) for (let y = y1; y <= y2; y++) if (visitor(x, y)) return;
      return;
    case FindOrder.UP_DOWN_RIGHT_LEFT:
      for (let x = x2; x >= x1; x--) for (let y = y1; y <= y2; y++) if (visitor(x, y)) return;
      return;
    case FindOrder.DOWN_UP_LEFT_RIGHT:
      for (let x = x1; x <= x2; x++) for (let y = y2; y >= y1; y--) if (visitor(x, y)) return;
      return;
    case FindOrder.DOWN_UP_RIGHT_LEFT:
      for (let x = x2; x >= x1; x--) for (let y = y2; y >= y1; y--) if (visitor(x, y)) return;
      return;
    case FindOrder.LEFT_RIGHT_UP_DOWN:
      for (let y = y1; y <= y2; y++) for (let x = x1; x <= x2; x++) if (visitor(x, y)) return;
      return;
    case FindOrder.LEFT_RIGHT_DOWN_UP:
      for (let y = y2; y >= y1; y--) for (let x = x1; x <= x2; x++) if (visitor(x, y)) return;
      return;
    case FindOrder.RIGHT_LEFT_UP_DOWN:
      for (let y = y1; y <= y2; y++) for (let x = x2; x >= x1; x--) if (visitor(x, y)) return;
      return;
    case FindOrder.RIGHT_LEFT_DOWN_UP:
      for (let y = y2; y >= y1; y--) for (let x = x2; x >= x1; x--) if (visitor(x, y)) return;
      return;
  }
}

function getPixel(img: RgbaImage, x: number, y: number): [number, number, number] {
  const idx = (y * img.width + x) * 4;
  return [img.data[idx], img.data[idx + 1], img.data[idx + 2]];
}

export function findColor(
  img: RgbaImage,
  rect: Rect,
  color: string | number,
  sim = 1,
  order: FindOrder = FindOrder.UP_DOWN_RIGHT_LEFT
): { x: number; y: number } {
  if (sim < 0 || sim > 1) throw new Error('Similarity must be between 0 and 1');
  const r = clampRect(rect, img.width, img.height);
  const items = parseColorDescribe(color);
  const maxShift = Math.floor((1 - sim) * MAX_COLOR_SHIFT);
  let hit = { x: -1, y: -1 };
  iterateRect(r, order, (x, y) => {
    const [pr, pg, pb] = getPixel(img, x, y);
    if (colorDescribeError(pr, pg, pb, items) <= maxShift) {
      hit = { x, y };
      return true;
    }
    return false;
  });
  return hit;
}

export function getColorCount(img: RgbaImage, rect: Rect, color: string | number, sim = 1): number {
  if (sim < 0 || sim > 1) throw new Error('Similarity must be between 0 and 1');
  const r = clampRect(rect, img.width, img.height);
  const items = parseColorDescribe(color);
  const maxShift = Math.floor((1 - sim) * MAX_COLOR_SHIFT);
  let count = 0;
  for (let y = r.y1; y <= r.y2; y++) {
    let idx = (y * img.width + r.x1) * 4;
    for (let x = r.x1; x <= r.x2; x++, idx += 4) {
      if (colorDescribeError(img.data[idx], img.data[idx + 1], img.data[idx + 2], items) <= maxShift) {
        count++;
      }
    }
  }
  return count;
}

export function isColor(img: RgbaImage, x: number, y: number, color: string | number, sim = 1): boolean {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return false;
  const items = parseColorDescribe(color);
  const maxShift = Math.floor((1 - sim) * MAX_COLOR_SHIFT);
  const [pr, pg, pb] = getPixel(img, x, y);
  return colorDescribeError(pr, pg, pb, items) <= maxShift;
}

export function whichColor(img: RgbaImage, x: number, y: number, color: string | number, sim = 1): number {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return 0;
  const items = parseColorDescribe(color);
  const maxShift = Math.floor((1 - sim) * MAX_COLOR_SHIFT);
  const [pr, pg, pb] = getPixel(img, x, y);
  for (let i = 0; i < items.length; i++) {
    if (colorItemError(pr, pg, pb, items[i]) <= maxShift) return i + 1;
  }
  return 0;
}

function buildPointDetails(
  img: RgbaImage,
  points: ParsedFeaturePoint[],
  ax: number,
  ay: number,
  pointIds?: string[]
): { total: number; details: PointMatchDetail[] } {
  let total = 0;
  const details: PointMatchDetail[] = [];
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    const px = ax + pt.x;
    const py = ay + pt.y;
    const oob = px < 0 || py < 0 || px >= img.width || py >= img.height;
    let delta = MAX_COLOR_SHIFT;
    let actualHex = 'OOB';
    if (!oob) {
      const [pr, pg, pb] = getPixel(img, px, py);
      actualHex = rgbToHex(pr, pg, pb);
      delta = colorDescribeError(pr, pg, pb, pt.items);
    }
    total += delta;
    details.push({
      pointId: pointIds?.[i] ?? String(i),
      dx: pt.x,
      dy: pt.y,
      x: px,
      y: py,
      expected: pt.rawColor,
      actualHex,
      delta,
      outOfBounds: oob,
    });
  }
  return { total, details };
}

export function findFeature(
  img: RgbaImage,
  rect: Rect,
  feature: string,
  sim = 0.9,
  order: FindOrder = FindOrder.UP_DOWN_RIGHT_LEFT,
  options?: { collectAllUpTo?: number; pointIds?: string[] }
): FeatureMatchResult {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (sim < 0 || sim > 1) throw new Error('Similarity must be between 0 and 1');
  const r = clampRect(rect, img.width, img.height);
  const pts = parseFeatureString(feature);
  const maxShift = Math.floor((1 - sim) * MAX_COLOR_SHIFT * pts.length);
  const { width, height, data } = img;
  const collectLimit = options?.collectAllUpTo ?? 1;
  const hits: Array<{ x: number; y: number; totalDelta: number }> = [];
  const ptCount = pts.length;

  iterateRect(r, order, (ax, ay) => {
    let sum = 0;
    for (let i = 0; i < ptCount; i++) {
      const pt = pts[i];
      const px = ax + pt.x;
      const py = ay + pt.y;
      if (px < 0 || py < 0 || px >= width || py >= height) {
        sum += MAX_COLOR_SHIFT;
      } else {
        const idx = (py * width + px) * 4;
        sum += colorDescribeError(data[idx], data[idx + 1], data[idx + 2], pt.items);
      }
      if (sum > maxShift) return false;
    }
    hits.push({ x: ax, y: ay, totalDelta: sum });
    return hits.length >= collectLimit;
  });

  const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  if (hits.length === 0) {
    return {
      found: false,
      x: -1,
      y: -1,
      totalDelta: -1,
      maxAllowedDelta: maxShift,
      elapsedMs,
      points: [],
      allHits: [],
    };
  }

  const first = hits[0];
  const { total, details } = buildPointDetails(img, pts, first.x, first.y, options?.pointIds);
  return {
    found: true,
    x: first.x,
    y: first.y,
    totalDelta: total,
    maxAllowedDelta: maxShift,
    elapsedMs,
    points: details,
    allHits: hits,
  };
}

export function isFeature(
  img: RgbaImage,
  absFeature: string,
  sim = 0.9,
  emulateEngine255Bug = true,
  pointIds?: string[]
): FeatureMatchResult {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (sim < 0 || sim > 1) throw new Error('Similarity must be between 0 and 1');
  const pts = parseFeatureString(absFeature);
  // lua_vision.cc:447 uses 255 * count instead of 765 * count!
  const multiplier = emulateEngine255Bug ? 255 : MAX_COLOR_SHIFT;
  const maxShift = Math.floor((1 - sim) * multiplier * pts.length);
  const { total, details } = buildPointDetails(img, pts, 0, 0, pointIds);
  const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  const found = total <= maxShift && details.every((d) => !d.outOfBounds);
  return {
    found,
    x: found ? pts[0].x : -1,
    y: found ? pts[0].y : -1,
    totalDelta: total,
    maxAllowedDelta: maxShift,
    elapsedMs,
    points: details,
    allHits: found ? [{ x: pts[0].x, y: pts[0].y, totalDelta: total }] : [],
  };
}

/**
 * Computes a pixel-wise RGBA overlay highlighting pixels matching `color` in bright neon green.
 */
export function buildColorMaskOverlay(img: RgbaImage, color: string, sim = 1): Uint8ClampedArray {
  const out = new Uint8ClampedArray(img.width * img.height * 4);
  const items = parseColorDescribe(color);
  const maxShift = Math.floor((1 - sim) * MAX_COLOR_SHIFT);
  for (let i = 0; i < img.data.length; i += 4) {
    if (colorDescribeError(img.data[i], img.data[i + 1], img.data[i + 2], items) <= maxShift) {
      out[i] = 0;
      out[i + 1] = 255;
      out[i + 2] = 128;
      out[i + 3] = 210;
    } else {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 155;
    }
  }
  return out;
}

/**
 * Compares two same-size RGBA images. Changed pixels are tinted magenta/red; identical pixels remain transparent.
 */
export function diffImages(
  imgA: RgbaImage,
  imgB: RgbaImage,
  perChannelTolerance = 0
): { overlay: Uint8ClampedArray; sameCount: number; diffCount: number } {
  if (imgA.width !== imgB.width || imgA.height !== imgB.height) {
    throw new Error(`两张图片尺寸不一致: ${imgA.width}x${imgA.height} vs ${imgB.width}x${imgB.height}`);
  }
  const out = new Uint8ClampedArray(imgA.width * imgA.height * 4);
  let sameCount = 0;
  let diffCount = 0;
  for (let i = 0; i < imgA.data.length; i += 4) {
    const dr = Math.abs(imgA.data[i] - imgB.data[i]);
    const dg = Math.abs(imgA.data[i + 1] - imgB.data[i + 1]);
    const db = Math.abs(imgA.data[i + 2] - imgB.data[i + 2]);
    if (dr <= perChannelTolerance && dg <= perChannelTolerance && db <= perChannelTolerance) {
      sameCount++;
      out[i + 3] = 0;
    } else {
      diffCount++;
      out[i] = 255;
      out[i + 1] = 48;
      out[i + 2] = 96;
      out[i + 3] = 175;
    }
  }
  return { overlay: out, sameCount, diffCount };
}

// ==================== ScriptGraphicHelper Helpers & Algorithms ====================

export function swapHexRgbBgr(hex: string): string {
  const h = normalizeHex(hex);
  return `${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`;
}

/**
 * Matches ScriptGraphicHelper's L/C/R anchor partition (fixing the exact x === width/4 boundary gap).
 */
export function assignAnchorKind(x: number, width: number): AnchorKind {
  if (width <= 0) return 'L';
  const q = width / 4;
  if (x > q * 3) return 'R';
  if (x > q) return 'C';
  return 'L';
}

const LOUPE_SPIRAL_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [-1, 0], [-1, 1], [0, 1], [1, 1], [1, 0], [1, -1], [0, -1], [-1, -1], // 3x3 ring (8)
  [-2, -1], [-2, 0], [-2, 1], [-2, 2], [-1, 2], [0, 2], [1, 2], [2, 2], // 5x5 ring (16)
  [2, 1], [2, 0], [2, -1], [2, -2], [1, -2], [0, -2], [-1, -2], [-2, -2],
];

/**
 * Mirrors ScriptGraphicHelper LoupeWriteBitmap.IsOffsetSame:
 *   2 = 5x5 neighborhood within tol (green, very stable)
 *   1 = 3x3 neighborhood within tol (amber, medium)
 *   0 = differs within 3x3 (red, edge/anti-aliased)
 */
export function computePixelStability(img: RgbaImage, cx: number, cy: number, tol = 10): 0 | 1 | 2 {
  const sample = (x: number, y: number): [number, number, number] => {
    if (x < 0 || y < 0 || x >= img.width || y >= img.height) return [0, 0, 0];
    const idx = (y * img.width + x) * 4;
    return [img.data[idx], img.data[idx + 1], img.data[idx + 2]];
  };
  const [cr, cg, cb] = sample(cx, cy);
  let firstDiff = LOUPE_SPIRAL_OFFSETS.length;
  for (let i = 0; i < LOUPE_SPIRAL_OFFSETS.length; i++) {
    const [dy, dx] = LOUPE_SPIRAL_OFFSETS[i];
    const [r, g, b] = sample(cx + dx, cy + dy);
    if (Math.abs(cr - r) > tol || Math.abs(cg - g) > tol || Math.abs(cb - b) > tol) {
      firstDiff = i;
      break;
    }
  }
  if (firstDiff === LOUPE_SPIRAL_OFFSETS.length) return 2;
  if (firstDiff >= 8) return 1;
  return 0;
}

export interface ParsedRangeText {
  manual: boolean;
  rect: Rect;
}

/**
 * Parses ScriptGraphicHelper's unified range field:
 *   - "m,x1,y1,x2,y2" -> manual locked ROI
 *   - "x1,y1,x2,y2"   -> auto-computed ROI
 */
export function parseRangeText(text: string): ParsedRangeText | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const manualMatch = trimmed.match(/^m\s*,\s*(.+)$/i);
  const manual = Boolean(manualMatch);
  const body = manualMatch ? manualMatch[1] : trimmed;
  const parts = body.split(',').map((s) => s.trim());
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number.parseInt(p, 10));
  if (nums.some((n, i) => !Number.isFinite(n) || !/^-?\d+$/.test(parts[i]))) return null;
  return {
    manual,
    rect: {
      x1: Math.min(nums[0], nums[2]),
      y1: Math.min(nums[1], nums[3]),
      x2: Math.max(nums[0], nums[2]),
      y2: Math.max(nums[1], nums[3]),
    },
  };
}

export function formatRangeText(rect: Rect, manual: boolean): string {
  const x1 = Math.round(Math.min(rect.x1, rect.x2));
  const y1 = Math.round(Math.min(rect.y1, rect.y2));
  const x2 = Math.round(Math.max(rect.x1, rect.x2));
  const y2 = Math.round(Math.max(rect.y1, rect.y2));
  return `${manual ? 'm,' : ''}${x1},${y1},${x2},${y2}`;
}

export function computeAutoRange(points: ColorPoint[], imgWidth: number, imgHeight: number, pad = 25): Rect | null {
  const active = points.filter((p) => p.enabled);
  if (active.length === 0) return null;
  let left = active[0].x;
  let right = active[0].x;
  let top = active[0].y;
  let bottom = active[0].y;
  for (let i = 1; i < active.length; i++) {
    const p = active[i];
    if (p.x < left) left = p.x;
    if (p.x > right) right = p.x;
    if (p.y < top) top = p.y;
    if (p.y > bottom) bottom = p.y;
  }
  const p = Math.max(0, Math.round(pad));
  const x1 = Math.max(0, Math.round(left - p));
  const y1 = Math.max(0, Math.round(top - p));
  const x2 = imgWidth > 0 ? Math.min(imgWidth - 1, Math.round(right + p)) : Math.round(right + p);
  const y2 = imgHeight > 0 ? Math.min(imgHeight - 1, Math.round(bottom + p)) : Math.round(bottom + p);
  return { x1, y1, x2, y2 };
}

export interface MergedOffsetResult {
  points: ColorPoint[];
  keptIndex: number;
  mergedCount: number;
  hex: string;
  cast: string;
}

/**
 * Mirrors ScriptGraphicHelper MainWindowViewModel.GetOffset_Click:
 *   - If duplicate (x, y) rows exist for selectedIndex, merges all matching-coordinate rows
 *     (without swallowing unrelated rows in between).
 *   - Otherwise merges the adjacent row pair (selectedIndex, selectedIndex + 1), or
 *     (selectedIndex - 1, selectedIndex) when selectedIndex is the last row.
 *   - Uses ceil((max - min) / 2) for cast so both endpoints remain inside center ± cast on odd spans.
 */
export function computeMergedOffset(points: ColorPoint[], selectedIndex: number): MergedOffsetResult | null {
  if (points.length < 2 || selectedIndex < 0 || selectedIndex >= points.length) {
    return null;
  }
  const target = points[selectedIndex];
  const dupIndices: number[] = [];
  for (let i = 0; i < points.length; i++) {
    if (points[i].x === target.x && points[i].y === target.y) {
      dupIndices.push(i);
    }
  }
  const groupIndices =
    dupIndices.length >= 2
      ? dupIndices
      : selectedIndex === points.length - 1
        ? [selectedIndex - 1, selectedIndex]
        : [selectedIndex, selectedIndex + 1];

  let minR = 255, minG = 255, minB = 255;
  let maxR = 0, maxG = 0, maxB = 0;
  for (const idx of groupIndices) {
    const c = hexToRgb(points[idx].hex);
    if (c.r < minR) minR = c.r;
    if (c.g < minG) minG = c.g;
    if (c.b < minB) minB = c.b;
    if (c.r > maxR) maxR = c.r;
    if (c.g > maxG) maxG = c.g;
    if (c.b > maxB) maxB = c.b;
  }
  const offR = Math.ceil((maxR - minR) / 2);
  const offG = Math.ceil((maxG - minG) / 2);
  const offB = Math.ceil((maxB - minB) / 2);
  const midR = Math.floor((minR + maxR) / 2);
  const midG = Math.floor((minG + maxG) / 2);
  const midB = Math.floor((minB + maxB) / 2);
  const hex = rgbToHex(midR, midG, midB);
  const cast = rgbToHex(offR, offG, offB);

  const keptOrigIdx = groupIndices[0];
  const removeSet = new Set(groupIndices.slice(1));
  const nextPoints: ColorPoint[] = [];
  let keptIndex = 0;
  for (let i = 0; i < points.length; i++) {
    if (removeSet.has(i)) continue;
    if (i === keptOrigIdx) {
      keptIndex = nextPoints.length;
      nextPoints.push({ ...points[i], hex, cast });
    } else {
      nextPoints.push({ ...points[i] });
    }
  }
  return { points: nextPoints, keptIndex, mergedCount: groupIndices.length, hex, cast };
}

export function scaleAnchorPoint(
  x: number,
  y: number,
  anchor: AnchorKind,
  devWidth: number,
  devHeight: number,
  targetWidth: number,
  targetHeight: number
): { x: number; y: number } {
  const dw = devWidth > 0 ? devWidth : targetWidth;
  const dh = devHeight > 0 ? devHeight : targetHeight;
  const multiple = dh > 0 ? targetHeight / dh : 1;
  const fy = Math.floor(y * multiple);
  if (anchor === 'C') {
    return { x: Math.floor(targetWidth / 2 - (dw / 2 - x) * multiple), y: fy };
  }
  if (anchor === 'R') {
    return { x: Math.floor(targetWidth - (dw - x) * multiple), y: fy };
  }
  return { x: Math.floor(x * multiple), y: fy };
}

function resolveSghRgbSpec(pt: { hex: string; cast?: string }, defaultCast: string) {
  const base = hexToRgb(pt.hex);
  const castRaw = (pt.cast !== undefined ? pt.cast : defaultCast).trim().toUpperCase();
  const castHex = isValidHex6(castRaw) ? castRaw : '000000';
  const cast = castHex === '000000' ? { r: 0, g: 0, b: 0 } : hexToRgb(castHex);
  const expected = castHex === '000000' ? normalizeHex(pt.hex) : `${normalizeHex(pt.hex)}-${castHex}`;
  return { r: base.r, g: base.g, b: base.b, sr: cast.r, sg: cast.g, sb: cast.b, expected };
}

/**
 * Mirrors ScriptGraphicHelper GraphicHelper.CompareColor (per-channel tolerance:
 * |actual - expected| <= offsetChannel + (255 - 255 * sim), fixing SGH's OffsetRGB[0] copy-paste bug on G/B).
 */
export function sghCompareColor(
  img: RgbaImage,
  points: ColorPoint[],
  defaultCast: string,
  sim = 0.95
): FeatureMatchResult {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const active = points.filter((p) => p.enabled);
  const similarity = Math.max(0, 255 - 255 * Math.max(0, Math.min(1, sim)));
  const maxAllowed = Math.floor(similarity * 3 * active.length);
  if (active.length === 0) {
    return { found: false, x: -1, y: -1, totalDelta: 0, maxAllowedDelta: 0, elapsedMs: 0, points: [], allHits: [] };
  }
  const eps = 1e-9;
  let found = true;
  let totalDelta = 0;
  const details: PointMatchDetail[] = [];
  for (let i = 0; i < active.length; i++) {
    const pt = active[i];
    const spec = resolveSghRgbSpec(pt, defaultCast);
    const px = Math.round(pt.x);
    const py = Math.round(pt.y);
    const oob = px < 0 || py < 0 || px >= img.width || py >= img.height;
    if (oob) {
      found = false;
      totalDelta += MAX_COLOR_SHIFT;
      details.push({
        pointId: String(i),
        dx: px,
        dy: py,
        x: px,
        y: py,
        expected: spec.expected,
        actualHex: 'OOB',
        delta: MAX_COLOR_SHIFT,
        outOfBounds: true,
      });
      continue;
    }
    const [pr, pg, pb] = getPixel(img, px, py);
    const dr = Math.abs(pr - spec.r);
    const dg = Math.abs(pg - spec.g);
    const db = Math.abs(pb - spec.b);
    const offR = Math.min(255, spec.sr + similarity);
    const offG = Math.min(255, spec.sg + similarity);
    const offB = Math.min(255, spec.sb + similarity);
    if (dr > offR + eps || dg > offG + eps || db > offB + eps) {
      found = false;
    }
    const delta = Math.max(0, dr - spec.sr) + Math.max(0, dg - spec.sg) + Math.max(0, db - spec.sb);
    totalDelta += delta;
    details.push({
      pointId: String(i),
      dx: px,
      dy: py,
      x: px,
      y: py,
      expected: spec.expected,
      actualHex: rgbToHex(pr, pg, pb),
      delta,
      outOfBounds: false,
    });
  }
  const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  return {
    found,
    x: found ? details[0].x : -1,
    y: found ? details[0].y : -1,
    totalDelta,
    maxAllowedDelta: maxAllowed,
    elapsedMs,
    points: details,
    allHits: found ? [{ x: details[0].x, y: details[0].y, totalDelta }] : [],
  };
}

/**
 * Mirrors ScriptGraphicHelper GraphicHelper.AnchorsCompareColor with L/C/R resolution scaling.
 */
export function anchorsCompareColor(
  img: RgbaImage,
  devWidth: number,
  devHeight: number,
  points: ColorPoint[],
  defaultCast: string,
  sim = 0.95
): FeatureMatchResult {
  const active = points.filter((p) => p.enabled);
  const dw = devWidth > 0 ? devWidth : img.width;
  const dh = devHeight > 0 ? devHeight : img.height;
  const scaled: ColorPoint[] = active.map((pt) => {
    const anchor = pt.anchor ?? assignAnchorKind(pt.x, dw);
    const pos = scaleAnchorPoint(pt.x, pt.y, anchor, dw, dh, img.width, img.height);
    return { ...pt, x: pos.x, y: pos.y };
  });
  return sghCompareColor(img, scaled, defaultCast, sim);
}

/**
 * Mirrors ScriptGraphicHelper GraphicHelper.FindMultiColor (per-channel tolerance, fixed G/B offset).
 */
export function sghFindMultiColor(
  img: RgbaImage,
  rect: Rect,
  points: ColorPoint[],
  defaultCast: string,
  sim = 0.95,
  order: FindOrder = FindOrder.LEFT_RIGHT_UP_DOWN,
  options?: { collectAllUpTo?: number }
): FeatureMatchResult {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const active = points.filter((p) => p.enabled);
  const similarity = Math.max(0, 255 - 255 * Math.max(0, Math.min(1, sim)));
  const maxAllowed = Math.floor(similarity * 3 * active.length);
  if (active.length === 0) {
    return { found: false, x: -1, y: -1, totalDelta: -1, maxAllowedDelta: 0, elapsedMs: 0, points: [], allHits: [] };
  }
  const r = clampRect(rect, img.width, img.height);
  const anchor = active[0];
  const specs = active.map((pt) => ({
    dx: Math.round(pt.x - anchor.x),
    dy: Math.round(pt.y - anchor.y),
    ...resolveSghRgbSpec(pt, defaultCast),
  }));
  const eps = 1e-9;
  const collectLimit = options?.collectAllUpTo ?? 1;
  const hits: Array<{ x: number; y: number; totalDelta: number }> = [];
  const { width, height, data } = img;

  iterateRect(r, order, (ax, ay) => {
    let total = 0;
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i];
      const px = ax + s.dx;
      const py = ay + s.dy;
      if (px < 0 || py < 0 || px >= width || py >= height) return false;
      const idx = (py * width + px) * 4;
      const dr = Math.abs(data[idx] - s.r);
      const dg = Math.abs(data[idx + 1] - s.g);
      const db = Math.abs(data[idx + 2] - s.b);
      if (
        dr > Math.min(255, s.sr + similarity) + eps ||
        dg > Math.min(255, s.sg + similarity) + eps ||
        db > Math.min(255, s.sb + similarity) + eps
      ) {
        return false;
      }
      total += Math.max(0, dr - s.sr) + Math.max(0, dg - s.sg) + Math.max(0, db - s.sb);
    }
    hits.push({ x: ax, y: ay, totalDelta: total });
    return hits.length >= collectLimit;
  });

  const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  if (hits.length === 0) {
    return { found: false, x: -1, y: -1, totalDelta: -1, maxAllowedDelta: maxAllowed, elapsedMs, points: [], allHits: [] };
  }
  const first = hits[0];
  const details: PointMatchDetail[] = specs.map((s, i) => {
    const px = first.x + s.dx;
    const py = first.y + s.dy;
    const [pr, pg, pb] = getPixel(img, px, py);
    const delta =
      Math.max(0, Math.abs(pr - s.r) - s.sr) +
      Math.max(0, Math.abs(pg - s.g) - s.sg) +
      Math.max(0, Math.abs(pb - s.b) - s.sb);
    return {
      pointId: String(i),
      dx: s.dx,
      dy: s.dy,
      x: px,
      y: py,
      expected: s.expected,
      actualHex: rgbToHex(pr, pg, pb),
      delta,
      outOfBounds: false,
    };
  });
  return {
    found: true,
    x: first.x,
    y: first.y,
    totalDelta: first.totalDelta,
    maxAllowedDelta: maxAllowed,
    elapsedMs,
    points: details,
    allHits: hits,
  };
}

// ==================== AutoLua2 & lr_compat.lua Exact Parity Helpers ====================

export const LAZYMAN_DEFAULT_SIM_TOL = 26;

/**
 * Matches C++ autolua_vision isInBitmapScope(bitmap, x, y, x1, y1) (vision_util.h:401-404).
 */
export function isRectInBounds(rect: Rect, width: number, height: number): boolean {
  if (width <= 0 || height <= 0) return false;
  const x1 = Math.round(rect.x1);
  const y1 = Math.round(rect.y1);
  const x2 = Math.round(rect.x2);
  const y2 = Math.round(rect.y2);
  return x2 >= x1 && y2 >= y1 && x1 >= 0 && y1 >= 0 && x2 < width && y2 < height;
}

/**
 * Exact port of lr_compat.lua normalizeSimOpt + simToChannelTol (lines 110-128).
 */
export function normalizeLazyManSim(sim: number): number {
  if (!Number.isFinite(sim)) return 0.9;
  const v = sim > 1 ? sim / 100 : sim;
  return Math.max(0, Math.min(1, v));
}

export function simToLazyManChannelTol(sim: number): number {
  const s = normalizeLazyManSim(sim);
  return Math.max(0, Math.min(255, Math.floor((1.0 - s) * 255 + 0.5 + 1e-9)));
}

/**
 * Exact port of lr_compat.lua mapDirToOrder (lines 254-264).
 */
export function mapLazyManDirToOrder(dir: number | undefined): FindOrder {
  if (dir === 2) return FindOrder.RIGHT_LEFT_DOWN_UP;
  if (dir === 3) return FindOrder.LEFT_RIGHT_DOWN_UP;
  if (dir === 4) return FindOrder.RIGHT_LEFT_UP_DOWN;
  return FindOrder.LEFT_RIGHT_UP_DOWN;
}

/**
 * Exact port of lr_compat.lua normalizeRegion (lines 276-312).
 * - (0, 0, 0, 0) means full screen [0, 0, w-1, h-1].
 * - Completely out-of-bounds rect returns null (never clamps to a 1px edge strip).
 */
export function normalizeLazyManRegion(rect: Rect, width: number, height: number, expandX = 0): Rect | null {
  if (width <= 0 || height <= 0) return null;
  let x1 = Math.floor(Number.isFinite(rect.x1) ? rect.x1 : 0);
  let y1 = Math.floor(Number.isFinite(rect.y1) ? rect.y1 : 0);
  let x2 = Math.floor(Number.isFinite(rect.x2) ? rect.x2 : 0);
  let y2 = Math.floor(Number.isFinite(rect.y2) ? rect.y2 : 0);
  if (x1 === 0 && y1 === 0 && x2 === 0 && y2 === 0) {
    return { x1: 0, y1: 0, x2: width - 1, y2: height - 1 };
  }
  if (x1 > x2) [x1, x2] = [x2, x1];
  if (y1 > y2) [y1, y2] = [y2, y1];
  if (x2 < 0 || y2 < 0 || x1 >= width || y1 >= height) {
    return null;
  }
  const ex = expandX > 0 ? Math.floor(expandX) : 0;
  if (ex > 0) {
    x1 -= ex;
    x2 += ex;
  }
  return {
    x1: Math.max(0, Math.min(width - 1, x1)),
    y1: Math.max(0, Math.min(height - 1, y1)),
    x2: Math.max(0, Math.min(width - 1, x2)),
    y2: Math.max(0, Math.min(height - 1, y2)),
  };
}

/**
 * Exact port of lr_compat.lua sanitizeColorDesc (lines 134-182).
 * Folds per-channel similarity tolerance into each alternative using max(explicitCast, tol)
 * so the returned descriptor can be passed to native C++ findFeature with sim = 1.0.
 */
export function sanitizeLazyManColorDesc(raw: string, explicitSimTol?: number): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const validParts: string[] = [];
  const to2 = (v: number) => Math.max(0, Math.min(255, Math.floor(v))).toString(16).padStart(2, '0').toUpperCase();
  for (const seg of trimmed.split('|')) {
    let s = seg.trim();
    if (!s) continue;
    let neg = '';
    if (s.startsWith('!')) {
      neg = '!';
      s = s.slice(1);
    }
    s = s.replace(/^(#|0[xX])/, '');
    const gamut = s.match(/^([0-9a-fA-F]{6})-([0-9a-fA-F]{6})$/);
    if (gamut) {
      const base = gamut[1].toUpperCase();
      const tol = gamut[2];
      let rT = Number.parseInt(tol.slice(0, 2), 16);
      let gT = Number.parseInt(tol.slice(2, 4), 16);
      let bT = Number.parseInt(tol.slice(4, 6), 16);
      if (explicitSimTol !== undefined) {
        rT = Math.max(rT, explicitSimTol);
        gT = Math.max(gT, explicitSimTol);
        bT = Math.max(bT, explicitSimTol);
      }
      validParts.push(`${neg}${base}-${to2(rT)}${to2(gT)}${to2(bT)}`);
    } else if (/^[0-9a-fA-F]{6}$/.test(s)) {
      const t = explicitSimTol !== undefined ? explicitSimTol : LAZYMAN_DEFAULT_SIM_TOL;
      const th = to2(t);
      validParts.push(`${neg}${s.toUpperCase()}-${th}${th}${th}`);
    }
  }
  return validParts.length > 0 ? validParts.join('|') : null;
}

/**
 * Builds the exact folded feature string that lr_compat.lua compatFindMultiColor passes
 * into native C++ findFeature(..., 1.0, order).
 */
export function buildLazyManFoldedFeature(
  points: ColorPoint[],
  defaultCast: string,
  sim: number
): { feature: string; tol: number; tolHex: string } {
  const active = points.filter((p) => p.enabled);
  const tol = simToLazyManChannelTol(sim);
  const tolHex = tol.toString(16).padStart(2, '0').toUpperCase();
  if (active.length === 0) return { feature: '', tol, tolHex };
  const anchor = active[0];
  const parts: string[] = [];
  for (const pt of active) {
    const prefix = pt.negate ? '!' : '';
    const hex = normalizeHex(pt.hex);
    const castRaw = (pt.cast !== undefined ? pt.cast : defaultCast).trim().toUpperCase();
    const cast = isValidHex6(castRaw) && castRaw !== '000000' ? `-${castRaw}` : '';
    const alts = pt.alts?.trim() ? `|${pt.alts.trim().replace(/^\|+/, '')}` : '';
    const clean = sanitizeLazyManColorDesc(`${prefix}${hex}${cast}${alts}`, tol);
    if (!clean) {
      throw new Error(`无效的懒人精灵颜色描述: "${hex}"`);
    }
    parts.push(`${pt.x - anchor.x}|${pt.y - anchor.y}|${clean}`);
  }
  return { feature: parts.join(','), tol, tolHex };
}
