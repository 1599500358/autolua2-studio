/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { AnchorKind, ColorPoint, FindOrder, Rect } from './visionTypes.js';
import {
  isValidHex6,
  mapLazyManDirToOrder,
  normalizeLazyManSim,
  parseFeatureString,
  rgbToHex,
  sanitizeLazyManColorDesc,
} from './visionMatcher.js';

export type ParsedSnippetKind =
  | 'lazyman-table'
  | 'autolua2-findFeature'
  | 'autolua2-isFeature'
  | 'autolua2-findColor'
  | 'autolua2-isColor'
  | 'sgh-dm-find'
  | 'sgh-cd-find'
  | 'sgh-cd-cmp'
  | 'sgh-autojs-find'
  | 'sgh-ec-find'
  | 'sgh-anchors-cmp'
  | 'sgh-anchors-str'
  | 'raw-feature';

export interface ParsedSnippet {
  name?: string;
  rect?: Rect;
  points: ColorPoint[];
  isAbsolute: boolean;
  sim?: number;
  order?: FindOrder;
  devWidth?: number;
  devHeight?: number;
  sourceKind: ParsedSnippetKind;
}

function makeColorPoint(id: string, x: number, y: number, rawColor: string): ColorPoint {
  const parts = rawColor.trim().split('|').map((s) => s.trim()).filter(Boolean);
  const cleanSeg = (seg: string) => {
    const bang = seg.startsWith('!') ? '!' : '';
    const body = (bang ? seg.slice(1) : seg).replace(/^(#|0[xX])/, '').toUpperCase();
    return `${bang}${body}`;
  };
  const first = cleanSeg(parts[0] ?? '000000');
  const m = first.match(/^(!?)([0-9A-F]{6})(?:-([0-9A-F]{6}))?$/);
  const negate = Boolean(m?.[1]);
  const hex = m && isValidHex6(m[2]) ? m[2] : '000000';
  const cast = m?.[3] && isValidHex6(m[3]) ? m[3] : undefined;
  const alts = parts.length > 1 ? parts.slice(1).map(cleanSeg).join('|') : undefined;
  return { id, x, y, hex, cast, alts, negate, enabled: true };
}

function parseOrderToken(token: string | undefined): FindOrder | undefined {
  if (!token) return undefined;
  const t = token.trim();
  if (/^[0-7]$/.test(t)) return Number(t) as FindOrder;
  const map: Record<string, FindOrder> = {
    'FindOrder.UP_DOWN_LEFT_RIGHT': FindOrder.UP_DOWN_LEFT_RIGHT,
    'FindOrder.UP_DOWN_RIGHT_LEFT': FindOrder.UP_DOWN_RIGHT_LEFT,
    'FindOrder.DOWN_UP_LEFT_RIGHT': FindOrder.DOWN_UP_LEFT_RIGHT,
    'FindOrder.DOWN_UP_RIGHT_LEFT': FindOrder.DOWN_UP_RIGHT_LEFT,
    'FindOrder.LEFT_RIGHT_UP_DOWN': FindOrder.LEFT_RIGHT_UP_DOWN,
    'FindOrder.LEFT_RIGHT_DOWN_UP': FindOrder.LEFT_RIGHT_DOWN_UP,
    'FindOrder.RIGHT_LEFT_UP_DOWN': FindOrder.RIGHT_LEFT_UP_DOWN,
    'FindOrder.RIGHT_LEFT_DOWN_UP': FindOrder.RIGHT_LEFT_DOWN_UP,
  };
  return map[t];
}

/**
 * Mirrors lr_compat.lua buildFeatureString (lines 205-246):
 * supports both comma-separated ("dx|dy|RRGGBB[-TOL][|alt],...") and
 * pipe-separated ("dx|dy|RRGGBB|dx2|dy2|...") formats, cleans spaces after '-'
 * and period-for-comma typos, and resyncs past malformed fragments.
 */
function parseLazyManOffsets(firstColor: string, offsetsStr: string, anchorX: number, anchorY: number): ColorPoint[] {
  const points: ColorPoint[] = [makeColorPoint('p0', anchorX, anchorY, firstColor)];
  if (!offsetsStr.trim()) return points;
  const normalized = offsetsStr
    .replace(/-\s+(\d+)/g, '-$1')
    .replace(/([0-9a-fA-F]{6}-[0-9a-fA-F]{6})\.(-?\d+\|)/g, '$1,$2')
    .replace(/([0-9a-fA-F]{6})\.(-?\d+\|)/g, '$1,$2');
  let idx = 1;
  if (normalized.includes(',')) {
    for (const item of normalized.split(',')) {
      const m = item.match(/^\s*(-?\d+)\s*\|\s*(-?\d+)\s*\|\s*(.+?)\s*$/);
      if (m && sanitizeLazyManColorDesc(m[3])) {
        points.push(makeColorPoint(`p${idx++}`, anchorX + Number(m[1]), anchorY + Number(m[2]), m[3]));
      }
    }
  } else {
    const tokens = normalized.split('|').map((t) => t.trim());
    let i = 0;
    while (i < tokens.length) {
      const t1 = tokens[i];
      const t2 = tokens[i + 1];
      const t3 = tokens[i + 2];
      if (t1 !== undefined && t2 !== undefined && t3 !== undefined && /^-?\d+$/.test(t1) && /^-?\d+$/.test(t2)) {
        if (sanitizeLazyManColorDesc(t3)) {
          points.push(makeColorPoint(`p${idx++}`, anchorX + Number(t1), anchorY + Number(t2), t3));
        }
        i += 3;
      } else {
        i += 1;
      }
    }
  }
  return points;
}

/**
 * Parses an AutoLua2 or LazyMan color/feature snippet into editable ROI + ColorPoints.
 * For relative feature snippets (findFeature / LazyMan table), anchor is placed at `(x1, y1)`
 * until the caller runs `findFeature` on a screenshot to snap to the actual matched `(x, y)`.
 */
export function parseColorSnippet(input: string, defaultAnchor = { x: 0, y: 0 }): ParsedSnippet {
  const text = input.trim();
  if (!text) throw new Error('输入内容为空');

  // 1. LazyMan table: {"名称", x1, y1, x2, y2, "RRGGBB[-CAST]", "dx|dy|RRGGBB|...", dir, sim}
  const lazyMatch = text.match(
    /\{\s*["']([^"']*)["']\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*["']([^"']+)["']\s*,\s*["']([^"']*)["'](?:\s*,\s*(-?\d+))?(?:\s*,\s*([0-9.]+))?\s*\}/
  );
  if (lazyMatch) {
    const [, name, sx1, sy1, sx2, sy2, firstColor, offsets, sdir, ssim] = lazyMatch;
    const rect: Rect = { x1: Number(sx1), y1: Number(sy1), x2: Number(sx2), y2: Number(sy2) };
    const anchorX = Math.max(0, rect.x1);
    const anchorY = Math.max(0, rect.y1);
    const sim = ssim !== undefined ? normalizeLazyManSim(Number(ssim)) : undefined;
    const dirNum = sdir !== undefined ? Number(sdir) : undefined;
    const order = mapLazyManDirToOrder(Number.isFinite(dirNum) ? dirNum : undefined);
    return {
      name: name || undefined,
      rect,
      points: parseLazyManOffsets(firstColor, offsets, anchorX, anchorY),
      isAbsolute: false,
      sim: sim !== undefined && Number.isFinite(sim) ? sim : 0.9,
      order,
      sourceKind: 'lazyman-table',
    };
  }

  // 2. AutoLua2 findFeature(x1, y1, x2, y2, "0|0|...", sim?, order?)
  const ffMatch = text.match(
    /findFeature\s*\(\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*["']([^"']+)["'](?:\s*,\s*([0-9.]+))?(?:\s*,\s*([A-Za-z0-9_.]+))?\s*\)/
  );
  if (ffMatch) {
    const [, sx1, sy1, sx2, sy2, featStr, ssim, sorder] = ffMatch;
    const rect: Rect = { x1: Number(sx1), y1: Number(sy1), x2: Number(sx2), y2: Number(sy2) };
    const parsed = parseFeatureString(featStr);
    const anchorX = Math.max(0, rect.x1);
    const anchorY = Math.max(0, rect.y1);
    return {
      rect,
      points: parsed.map((p, i) => makeColorPoint(`p${i}`, anchorX + p.x, anchorY + p.y, p.rawColor)),
      isAbsolute: false,
      sim: ssim !== undefined ? Number(ssim) : 1,
      order: parseOrderToken(sorder) ?? FindOrder.UP_DOWN_RIGHT_LEFT,
      sourceKind: 'autolua2-findFeature',
    };
  }

  // 3. AutoLua2 isFeature("100|200|...", sim?)
  const ifMatch = text.match(/isFeature\s*\(\s*["']([^"']+)["'](?:\s*,\s*([0-9.]+))?\s*\)/);
  if (ifMatch) {
    const [, featStr, ssim] = ifMatch;
    const parsed = parseFeatureString(featStr);
    const pts = parsed.map((p, i) => makeColorPoint(`p${i}`, p.x, p.y, p.rawColor));
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    return {
      rect: { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) },
      points: pts,
      isAbsolute: true,
      sim: ssim !== undefined ? Number(ssim) : 1,
      sourceKind: 'autolua2-isFeature',
    };
  }

  // 4. AutoLua2 findColor(x1, y1, x2, y2, "RRGGBB" | 0xRRGGBB, sim?, order?)
  const fcMatch = text.match(
    /findColor\s*\(\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(?:["']([^"']+)["']|0x([0-9a-fA-F]{6}))(?:\s*,\s*([0-9.]+))?(?:\s*,\s*([A-Za-z0-9_.]+))?\s*\)/i
  );
  if (fcMatch) {
    const [, sx1, sy1, sx2, sy2, strColor, hexColor, ssim, sorder] = fcMatch;
    const rect: Rect = { x1: Number(sx1), y1: Number(sy1), x2: Number(sx2), y2: Number(sy2) };
    return {
      rect,
      points: [makeColorPoint('p0', rect.x1, rect.y1, strColor ?? hexColor)],
      isAbsolute: false,
      sim: ssim !== undefined ? Number(ssim) : 1,
      order: parseOrderToken(sorder) ?? FindOrder.UP_DOWN_RIGHT_LEFT,
      sourceKind: 'autolua2-findColor',
    };
  }

  // 4b. AutoLua2 isColor(x, y, "RRGGBB" | 0xRRGGBB, sim?)
  const icMatch = text.match(
    /isColor\s*\(\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(?:["']([^"']+)["']|0x([0-9a-fA-F]{6}))(?:\s*,\s*([0-9.]+))?\s*\)/i
  );
  if (icMatch) {
    const [, sx, sy, strColor, hexColor, ssim] = icMatch;
    const x = Number(sx);
    const y = Number(sy);
    return {
      rect: { x1: x, y1: y, x2: x, y2: y },
      points: [makeColorPoint('p0', x, y, strColor ?? hexColor)],
      isAbsolute: true,
      sim: ssim !== undefined ? Number(ssim) : 1,
      sourceKind: 'autolua2-isColor',
    };
  }

  // 4c. SGH AnchorsCompareStr: w,h,{{Anchors.Left,x,y,r,g,b},...}
  const sghAnchorsMatch = text.match(/^\s*(\d+)\s*,\s*(\d+)\s*,\s*\{([\s\S]+)\}\s*$/);
  if (sghAnchorsMatch && /Anchors\.(Left|Center|Right)/.test(sghAnchorsMatch[3])) {
    const devWidth = Number(sghAnchorsMatch[1]);
    const devHeight = Number(sghAnchorsMatch[2]);
    const itemRe = /\{\s*Anchors\.(Left|Center|Right)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\}/g;
    const pts: ColorPoint[] = [];
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(sghAnchorsMatch[3])) !== null) {
      const anchor: AnchorKind = m[1] === 'Right' ? 'R' : m[1] === 'Center' ? 'C' : 'L';
      const r = Number(m[4]) & 0xff;
      const g = Number(m[5]) & 0xff;
      const b = Number(m[6]) & 0xff;
      pts.push({
        id: `p${pts.length}`,
        x: Number(m[2]),
        y: Number(m[3]),
        hex: rgbToHex(r, g, b),
        enabled: true,
        anchor,
        devWidth,
        devHeight,
      });
    }
    if (pts.length > 0) {
      const xs = pts.map((p) => p.x);
      const ys = pts.map((p) => p.y);
      return {
        rect: { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) },
        points: pts,
        isAbsolute: true,
        devWidth,
        devHeight,
        sourceKind: 'sgh-anchors-cmp',
      };
    }
  }

  // 4d. SGH AnchorsCompareStrTest: "L|x|y|rrggbb,C|x|y|rrggbb"
  const unquoted = text.replace(/^["']|["']$/g, '').trim();
  if (/^[LCR]\|-?\d+\|-?\d+\|[0-9a-fA-F]{6}(-[0-9a-fA-F]{6})?(?:\s*,\s*[LCR]\|-?\d+\|-?\d+\|[0-9a-fA-F]{6}(-[0-9a-fA-F]{6})?)*$/i.test(unquoted)) {
    const pts = unquoted.split(',').map((seg, i) => {
      const [a, sx, sy, col] = seg.trim().split('|');
      const pt = makeColorPoint(`p${i}`, Number(sx), Number(sy), col);
      pt.anchor = a.toUpperCase() as AnchorKind;
      return pt;
    });
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    return {
      rect: { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) },
      points: pts,
      isAbsolute: true,
      sourceKind: 'sgh-anchors-str',
    };
  }

  // 4e. SGH 触动多点比色: {{x,y,0xrrggbb},...}
  if (/^\{\s*\{\s*-?\d+\s*,\s*-?\d+\s*,\s*0x[0-9a-fA-F]{6}\s*\}/.test(text)) {
    const itemRe = /\{\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*0x([0-9a-fA-F]{6})\s*\}/gi;
    const pts: ColorPoint[] = [];
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(text)) !== null) {
      pts.push(makeColorPoint(`p${pts.length}`, Number(m[1]), Number(m[2]), m[3]));
    }
    if (pts.length > 0) {
      const xs = pts.map((p) => p.x);
      const ys = pts.map((p) => p.y);
      return {
        rect: { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) },
        points: pts,
        isAbsolute: true,
        sourceKind: 'sgh-cd-cmp',
      };
    }
  }

  // 4f. SGH 触动多点找色: 0xrrggbb(|0xoff)?,"dx|dy|0xrrggbb(|0xoff)?,...",90,x1,y1,x2,y2
  const cdFindMatch = text.match(
    /^\s*0x([0-9a-fA-F]{6})(?:\|0x([0-9a-fA-F]{6}))?\s*,\s*["']([^"']*)["']\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*$/i
  );
  if (cdFindMatch) {
    const [, firstHex, firstCast, restStr, ssim, sx1, sy1, sx2, sy2] = cdFindMatch;
    const rect: Rect = { x1: Number(sx1), y1: Number(sy1), x2: Number(sx2), y2: Number(sy2) };
    const ax = Math.max(0, rect.x1);
    const ay = Math.max(0, rect.y1);
    const pts: ColorPoint[] = [makeColorPoint('p0', ax, ay, firstCast ? `${firstHex}-${firstCast}` : firstHex)];
    if (restStr.trim()) {
      for (const seg of restStr.split(',')) {
        const parts = seg.trim().split('|');
        if (parts.length >= 3) {
          const dx = Number.parseInt(parts[0], 10);
          const dy = Number.parseInt(parts[1], 10);
          const col = parts[2].replace(/^0x/i, '');
          const cast = parts[3]?.replace(/^0x/i, '');
          if (Number.isFinite(dx) && Number.isFinite(dy) && isValidHex6(col)) {
            pts.push(makeColorPoint(`p${pts.length}`, ax + dx, ay + dy, cast && isValidHex6(cast) ? `${col}-${cast}` : col));
          }
        }
      }
    }
    const simNum = Number(ssim);
    return {
      rect,
      points: pts,
      isAbsolute: false,
      sim: simNum > 1 ? Math.max(0, Math.min(1, simNum / 100)) : simNum,
      sourceKind: 'sgh-cd-find',
    };
  }

  // 4g. SGH EC多点找色: "0xrrggbb(-0xoff)?","dx|dy|0xrrggbb(-0xoff)?,...",0.9,x1,y1,x2,y2
  const ecFindMatch = text.match(
    /^\s*["']0x([0-9a-fA-F]{6})(?:-0x([0-9a-fA-F]{6}))?["']\s*,\s*["']([^"']*)["']\s*,\s*([0-9.]+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*$/i
  );
  if (ecFindMatch) {
    const [, firstHex, firstCast, restStr, ssim, sx1, sy1, sx2, sy2] = ecFindMatch;
    const rect: Rect = { x1: Number(sx1), y1: Number(sy1), x2: Number(sx2), y2: Number(sy2) };
    const ax = Math.max(0, rect.x1);
    const ay = Math.max(0, rect.y1);
    const pts: ColorPoint[] = [makeColorPoint('p0', ax, ay, firstCast ? `${firstHex}-${firstCast}` : firstHex)];
    if (restStr.trim()) {
      for (const seg of restStr.split(',')) {
        const m = seg.trim().match(/^(-?\d+)\|(-?\d+)\|0x([0-9a-fA-F]{6})(?:-0x([0-9a-fA-F]{6}))?$/i);
        if (m) {
          pts.push(makeColorPoint(`p${pts.length}`, ax + Number(m[1]), ay + Number(m[2]), m[4] ? `${m[3]}-${m[4]}` : m[3]));
        }
      }
    }
    return {
      rect,
      points: pts,
      isAbsolute: false,
      sim: Number(ssim),
      sourceKind: 'sgh-ec-find',
    };
  }

  // 4h. SGH Auto.js 多点找色: "#rrggbb",[[dx,dy,"#rrggbb"],...],{region:[x,y,w,h],threshold:[26]}
  const ajMatch = text.match(
    /^\s*["']#([0-9a-fA-F]{6})["']\s*,\s*\[([\s\S]*)\]\s*,\s*\{\s*region\s*:\s*\[\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\](?:\s*,\s*threshold\s*:\s*\[?\s*(\d+)\s*\]?)?\s*\}\s*$/i
  );
  if (ajMatch) {
    const [, firstHex, arrBody, sx, sy, sw, sh, sth] = ajMatch;
    const x1 = Number(sx);
    const y1 = Number(sy);
    const rect: Rect = { x1, y1, x2: x1 + Number(sw), y2: y1 + Number(sh) };
    const ax = Math.max(0, x1);
    const ay = Math.max(0, y1);
    const pts: ColorPoint[] = [makeColorPoint('p0', ax, ay, firstHex)];
    const itemRe = /\[\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*["']#([0-9a-fA-F]{6})["']\s*\]/gi;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(arrBody)) !== null) {
      pts.push(makeColorPoint(`p${pts.length}`, ax + Number(m[1]), ay + Number(m[2]), m[3]));
    }
    const sim = sth !== undefined ? Number(Math.max(0, Math.min(1, 1 - Number(sth) / 255)).toFixed(2)) : 0.9;
    return { rect, points: pts, isAbsolute: false, sim, sourceKind: 'sgh-autojs-find' };
  }

  // 4i. SGH 大漠/乐玩多点找色: x1,y1,x2,y2,"rrggbb(-off)?","dx|dy|rrggbb(-off)?,..."
  const dmMatch = text.match(
    /^\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*["']([0-9a-fA-F]{6}(?:-[0-9a-fA-F]{6})?)["']\s*,\s*["']([^"']*)["']\s*$/
  );
  if (dmMatch) {
    const [, sx1, sy1, sx2, sy2, firstCol, restStr] = dmMatch;
    const rect: Rect = { x1: Number(sx1), y1: Number(sy1), x2: Number(sx2), y2: Number(sy2) };
    const ax = Math.max(0, rect.x1);
    const ay = Math.max(0, rect.y1);
    const pts: ColorPoint[] = [makeColorPoint('p0', ax, ay, firstCol)];
    if (restStr.trim()) {
      const parsed = parseFeatureString(restStr);
      for (const p of parsed) {
        pts.push(makeColorPoint(`p${pts.length}`, ax + p.x, ay + p.y, p.rawColor));
      }
    }
    return { rect, points: pts, isAbsolute: false, sourceKind: 'sgh-dm-find' };
  }

  // 5. Raw AutoLua2 / SGH feature string: "0|0|FF0000-101010,5|-2|00FF00"
  if (unquoted.includes('|')) {
    const parsed = parseFeatureString(unquoted);
    const isAbs = parsed[0].x !== 0 || parsed[0].y !== 0;
    const ax = isAbs ? 0 : defaultAnchor.x;
    const ay = isAbs ? 0 : defaultAnchor.y;
    return {
      points: parsed.map((p, i) => makeColorPoint(`p${i}`, ax + p.x, ay + p.y, p.rawColor)),
      isAbsolute: isAbs,
      sourceKind: 'raw-feature',
    };
  }

  throw new Error('无法识别该图色表达式，支持 AutoLua2 findFeature/isFeature/findColor/isColor、懒人精灵表、大漠/触动/EC/Auto.js/锚点比色及原始特征串。');
}
