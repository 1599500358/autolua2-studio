/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import {
  CodeFormat,
  ColorPoint,
  DEFAULT_SGH_DIY_FORMAT,
  FIND_ORDER_OPTIONS,
  FindOrder,
  Rect,
  SghDiyFormatConfig,
} from './visionTypes.js';
import { assignAnchorKind, hexToRgb, isValidHex6, normalizeHex, swapHexRgbBgr } from './visionMatcher.js';

export interface CodeGenInput {
  name: string;
  rect: Rect;
  points: ColorPoint[];
  sim: number;
  order: FindOrder;
  defaultCast: string;
  format: CodeFormat;
  templateImageName?: string;
  customTemplate?: string;
  diyFormat?: SghDiyFormatConfig;
  devWidth?: number;
  devHeight?: number;
  imageWidth?: number;
  imageHeight?: number;
}

export function isSghFormat(format: CodeFormat): boolean {
  return format.startsWith('sgh-');
}

export function isAnchorFormat(format: CodeFormat): boolean {
  return format === 'sgh-anchors-cmp' || format === 'sgh-anchors-str';
}

export function isCompareFormat(format: CodeFormat, diyFormat?: SghDiyFormatConfig): boolean {
  if (
    format === 'autolua2-isFeature' ||
    format === 'autolua2-isColor' ||
    format === 'sgh-cmpcolor' ||
    format === 'sgh-aj-cmp' ||
    format === 'sgh-cd-cmp' ||
    format === 'sgh-anchors-cmp' ||
    format === 'sgh-anchors-str'
  ) {
    return true;
  }
  return format === 'sgh-diy' && (diyFormat?.colorMode ?? DEFAULT_SGH_DIY_FORMAT.colorMode) === 1;
}

export interface CodeGenOutput {
  code: string;
  feature: string;
  absFeature: string;
  firstColor: string;
  lrOffsets: string;
  warnings: string[];
}

export function formatPointColor(pt: ColorPoint, defaultCast: string): string {
  const prefix = pt.negate ? '!' : '';
  const hex = normalizeHex(pt.hex);
  const castRaw = (pt.cast !== undefined ? pt.cast : defaultCast).trim().toUpperCase();
  const cast = isValidHex6(castRaw) && castRaw !== '000000' ? `-${castRaw}` : '';
  const alts = pt.alts?.trim()
    ? `|${pt.alts
        .trim()
        .replace(/^\|+/, '')
        .toUpperCase()}`
    : '';
  return `${prefix}${hex}${cast}${alts}`;
}

export function buildFeatureStrings(
  points: ColorPoint[],
  defaultCast: string
): { feature: string; absFeature: string; firstColor: string; lrOffsets: string } {
  const active = points.filter((p) => p.enabled);
  if (active.length === 0) {
    return { feature: '', absFeature: '', firstColor: '', lrOffsets: '' };
  }
  const anchor = active[0];
  const firstColor = formatPointColor(anchor, defaultCast);
  const relParts: string[] = [];
  const absParts: string[] = [];
  const lrParts: string[] = [];

  for (let i = 0; i < active.length; i++) {
    const pt = active[i];
    const col = formatPointColor(pt, defaultCast);
    const dx = pt.x - anchor.x;
    const dy = pt.y - anchor.y;
    relParts.push(`${dx}|${dy}|${col}`);
    absParts.push(`${pt.x}|${pt.y}|${col}`);
    if (i > 0) {
      lrParts.push(`${dx}|${dy}|${col}`);
    }
  }

  return {
    feature: relParts.join(','),
    absFeature: absParts.join(','),
    firstColor,
    lrOffsets: lrParts.join('|'),
  };
}

function getOrderConst(order: FindOrder): string {
  return FIND_ORDER_OPTIONS.find((o) => o.value === order)?.constName ?? 'FindOrder.UP_DOWN_RIGHT_LEFT';
}

function formatSim(sim: number): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(sim) ? sim : 0.9));
  return Number(clamped.toFixed(4)).toString();
}

function resolveSghOffset(pt: ColorPoint, defaultCast: string): string {
  const raw = (pt.cast !== undefined ? pt.cast : defaultCast).trim().toUpperCase();
  return isValidHex6(raw) ? raw : '000000';
}

function rgbToJavaByte(n: number): number {
  const v = Math.max(0, Math.min(255, Math.round(n)));
  return v > 127 ? v - 256 : v;
}

function trimTrailing(str: string, suffix: string): string {
  if (!suffix) return str;
  let out = str;
  while (out.endsWith(suffix)) {
    out = out.slice(0, out.length - suffix.length);
  }
  return out;
}

function generateSghDiy(
  active: ColorPoint[],
  defaultCast: string,
  rectStr: string,
  cfgInput?: SghDiyFormatConfig
): string {
  const cfg: SghDiyFormatConfig = { ...DEFAULT_SGH_DIY_FORMAT, ...cfgInput };
  const colorMode: 0 | 1 = cfg.colorMode === 1 ? 1 : 0;
  const rangePos = [-1, 0, 1, 2].includes(cfg.range) ? cfg.range : -1;
  const pointPos = [-1, 0, 1, 2].includes(cfg.point) ? cfg.point : -1;
  const fmtCol = (pt: ColorPoint, prefixOffset: boolean): string => {
    const baseHex = normalizeHex(pt.hex);
    const colHex = (cfg.bgr ? swapHexRgbBgr(baseHex) : baseHex).toLowerCase();
    const off = resolveSghOffset(pt, defaultCast);
    if (off === '000000') return `${cfg.colorPrefix}${colHex}`;
    const offOut = cfg.bgr ? swapHexRgbBgr(off) : off;
    return `${cfg.colorPrefix}${colHex}-${prefixOffset ? cfg.colorPrefix : ''}${offOut}`;
  };

  if (colorMode === 1) {
    let result = '"';
    for (const pt of active) {
      result += `${pt.x}${cfg.childSplit}${pt.y}${cfg.childSplit}${fmtCol(pt, false)}${cfg.parentSplit}`;
    }
    result = `${trimTrailing(result, cfg.parentSplit)}"`;
    if (pointPos === 0) result = `x,y,${result}`;
    else if (pointPos > 0) result = `${result},x,y`;
    return `${cfg.prefix}${result}${cfg.suffix}`;
  }

  const start = active[0];
  let result = '"';
  if (cfg.startPoint) {
    result += `0${cfg.childSplit}0${cfg.childSplit}`;
  }
  result += `${fmtCol(start, true)}"${cfg.parentSplit}"`;
  for (let i = 1; i < active.length; i++) {
    const pt = active[i];
    const dx = pt.x - start.x;
    const dy = pt.y - start.y;
    result += `${dx}${cfg.childSplit}${dy}${cfg.childSplit}${fmtCol(pt, true)}${cfg.parentSplit}`;
  }
  result = `${trimTrailing(result, cfg.parentSplit)}"`;
  if (rangePos === 0) result = `${rectStr},${result}`;
  else if (pointPos === 0) result = `x,y,${result}`;
  if (rangePos === 1) result = `${result},${rectStr}`;
  else if (pointPos === 1) result = `${result},x,y`;
  if (rangePos === 2) result = `${result},${rectStr}`;
  else if (pointPos === 2) result = `${result},x,y`;
  return `${cfg.prefix}${result}${cfg.suffix}`;
}

export function generateVisionCode(input: CodeGenInput): CodeGenOutput {
  const warnings: string[] = [];
  const active = input.points.filter((p) => p.enabled);
  const x1 = Math.round(Math.min(input.rect.x1, input.rect.x2));
  const y1 = Math.round(Math.min(input.rect.y1, input.rect.y2));
  const x2 = Math.round(Math.max(input.rect.x1, input.rect.x2));
  const y2 = Math.round(Math.max(input.rect.y1, input.rect.y2));
  const w = x2 - x1 + 1;
  const h = y2 - y1 + 1;
  const sim = formatSim(input.sim);
  const orderConst = getOrderConst(input.order);
  const name = input.name.trim() || 'target';
  const safeVar = name.replace(/[^a-zA-Z0-9_\u4e00-\u9fa5]/g, '_');

  const sghMode = isSghFormat(input.format);
  if (input.imageWidth && input.imageHeight) {
    if (input.format === 'lazyman-table') {
      if (x2 < 0 || y2 < 0 || x1 >= input.imageWidth || y1 >= input.imageHeight) {
        warnings.push(`区域 [${x1},${y1},${x2},${y2}] 完全超出图片范围 (${input.imageWidth}x${input.imageHeight})，lr_compat 会直接返回未命中。`);
      } else if (x1 < 0 || y1 < 0 || x2 >= input.imageWidth || y2 >= input.imageHeight) {
        warnings.push(`区域 [${x1},${y1},${x2},${y2}] 部分超出图片范围 (${input.imageWidth}x${input.imageHeight})，lr_compat 运行时会自动裁剪到屏幕内。`);
      }
    } else if (x1 < 0 || y1 < 0 || x2 >= input.imageWidth || y2 >= input.imageHeight) {
      warnings.push(
        sghMode
          ? `区域 [${x1},${y1},${x2},${y2}] 超出图片范围 (${input.imageWidth}x${input.imageHeight})。`
          : `区域 [${x1},${y1},${x2},${y2}] 超出图片范围 (${input.imageWidth}x${input.imageHeight})；C++ autolua_vision 越界会抛出越界错误。`
      );
    }
  }

  const { feature, absFeature, firstColor, lrOffsets } = buildFeatureStrings(active, input.defaultCast);
  const imgFile = input.templateImageName?.trim() || `${safeVar}.png`;
  const anchor = active[0];

  let code = '';
  switch (input.format) {
    case 'autolua2-findFeature':
      code = feature
        ? `local x, y = findFeature(${x1}, ${y1}, ${x2}, ${y2}, "${feature}", ${sim}, ${orderConst})`
        : '-- 请先在画布上至少选取 1 个颜色点';
      break;

    case 'autolua2-findFeature-tap':
      code = feature
        ? `-- ${name}\nlocal x, y = findFeature(${x1}, ${y1}, ${x2}, ${y2}, "${feature}", ${sim}, ${orderConst})\nif x ~= -1 then\n    tap(x, y)\n    sleep(300)\nend`
        : '-- 请先在画布上至少选取 1 个颜色点';
      break;

    case 'autolua2-isFeature':
      code = absFeature
        ? `local matched = isFeature("${absFeature}", ${sim})`
        : '-- 请先在画布上至少选取 1 个颜色点';
      break;

    case 'autolua2-findColor':
      code = firstColor
        ? `local x, y = findColor(${x1}, ${y1}, ${x2}, ${y2}, "${firstColor}", ${sim}, ${orderConst})`
        : '-- 请先在画布上选取 1 个颜色点';
      break;

    case 'autolua2-isColor':
      code = anchor
        ? `local matched = isColor(${anchor.x}, ${anchor.y}, "${firstColor}", ${sim})`
        : '-- 请先在画布上选取 1 个颜色点';
      break;

    case 'autolua2-getColorCount':
      code = firstColor
        ? `local count = getColorCount(${x1}, ${y1}, ${x2}, ${y2}, "${firstColor}", ${sim})`
        : '-- 请先在画布上选取 1 个颜色点';
      break;

    case 'lazyman-table':
      code = firstColor
        ? `local color_${safeVar} = { "${name}", ${x1}, ${y1}, ${x2}, ${y2}, "${firstColor}", "${lrOffsets}", 0, ${sim} }`
        : '-- 请先在画布上至少选取 1 个颜色点';
      break;

    case 'autolua2-ocr':
      // saveScreen uses half-open [x, x1) x [y, y1), so +1 on x2/y2 preserves the inclusive ROI pixel!
      code = [
        `-- ${name} MNN PP-OCRv6-tiny 区域识别 (完整 det+rec，智能四角补边)`,
        `updateScreen()`,
        `local imgPath = Ocr:getCacheDir() .. "/_ocr_${safeVar}.png"`,
        `saveScreen(${x1}, ${y1}, ${x2 + 1}, ${y2 + 1}, imgPath, "png")`,
        `local f = io.open(imgPath, "rb")`,
        `local bytes = f and f:read("*a") or ""; if f then f:close() end`,
        `local rawJson = Ocr:recognizeBytes(bytes, 16, -1, -1, -1)`,
        `pcall(os.remove, imgPath)`,
        `local items = json.decode(rawJson) or {}`,
        `for _, it in ipairs(items) do print(it.label, it.x, it.y, it.w, it.h) end`,
      ].join('\n');
      break;

    case 'autolua2-ocr-line':
      code = [
        `-- ${name} MNN PP-OCRv6-tiny 极速单行识别 (跳过 det 检测头，适合数字/名称)`,
        `updateScreen()`,
        `local imgPath = Ocr:getCacheDir() .. "/_ocr_${safeVar}.png"`,
        `saveScreen(${x1}, ${y1}, ${x2 + 1}, ${y2 + 1}, imgPath, "png")`,
        `local f = io.open(imgPath, "rb")`,
        `local bytes = f and f:read("*a") or ""; if f then f:close() end`,
        `local rawJson = Ocr:recognizeLineBytes(bytes)`,
        `pcall(os.remove, imgPath)`,
        `local items = json.decode(rawJson) or {}`,
        `local text = (items[1] and items[1].label) or ""`,
        `print("${name}:", text)`,
      ].join('\n');
      break;

    case 'autolua2-findImage':
      code = `-- ${name} (findImage 返回 3 个值: x, y, 1-based索引)\nlocal x, y, idx = findImage(${x1}, ${y1}, ${x2}, ${y2}, "${imgFile}", ${sim}, ${orderConst})\nif x ~= -1 then\n    tap(x, y)\nend`;
      break;

    case 'sgh-cmpcolor': {
      if (active.length === 0) break;
      const parts = active.map((pt) => {
        const hex = normalizeHex(pt.hex).toLowerCase();
        const off = resolveSghOffset(pt, input.defaultCast);
        return `${pt.x}|${pt.y}|${off === '000000' ? hex : `${hex}-${off}`}`;
      });
      code = `"${parts.join(',')}"`;
      break;
    }

    case 'sgh-dm-find': {
      if (!anchor) break;
      const fmt = (pt: ColorPoint) => {
        const hex = normalizeHex(pt.hex).toLowerCase();
        const off = resolveSghOffset(pt, input.defaultCast);
        return off === '000000' ? hex : `${hex}-${off}`;
      };
      const rest = active.slice(1).map((pt) => `${pt.x - anchor.x}|${pt.y - anchor.y}|${fmt(pt)}`);
      code = `${x1},${y1},${x2},${y2},"${fmt(anchor)}","${rest.join(',')}"`;
      break;
    }

    case 'sgh-aj-find': {
      if (!anchor) break;
      const fmt = (pt: ColorPoint) => {
        const bgr = swapHexRgbBgr(pt.hex).toLowerCase();
        const off = resolveSghOffset(pt, input.defaultCast);
        return off === '000000' ? bgr : `${bgr}-${swapHexRgbBgr(off)}`;
      };
      const rest = active.slice(1).map((pt) => `${pt.x - anchor.x}|${pt.y - anchor.y}|${fmt(pt)}`);
      code = `${x1},${y1},${x2},${y2},"${fmt(anchor)}","${rest.join(',')}"`;
      break;
    }

    case 'sgh-aj-cmp': {
      if (active.length === 0) break;
      const parts = active.map((pt) => {
        const bgr = swapHexRgbBgr(pt.hex).toLowerCase();
        const off = resolveSghOffset(pt, input.defaultCast);
        return `${pt.x}|${pt.y}|${off === '000000' ? bgr : `${bgr}-${swapHexRgbBgr(off)}`}`;
      });
      code = `"${parts.join(',')}"`;
      break;
    }

    case 'sgh-cd-find': {
      if (!anchor) break;
      const fmt = (pt: ColorPoint) => {
        const hex = normalizeHex(pt.hex).toLowerCase();
        const off = resolveSghOffset(pt, input.defaultCast);
        return off === '000000' ? `0x${hex}` : `0x${hex}|0x${off}`;
      };
      const rest = active.slice(1).map((pt) => `${pt.x - anchor.x}|${pt.y - anchor.y}|${fmt(pt)}`);
      const simPct = Math.round(Math.max(0, Math.min(1, Number.isFinite(input.sim) ? input.sim : 0.9)) * 100);
      code = `${fmt(anchor)},"${rest.join(',')}",${simPct},${x1},${y1},${x2},${y2}`;
      break;
    }

    case 'sgh-cd-cmp': {
      if (active.length === 0) break;
      const parts = active.map((pt) => `{${pt.x},${pt.y},0x${normalizeHex(pt.hex).toLowerCase()}}`);
      code = `{${parts.join(',')}}`;
      break;
    }

    case 'sgh-autojs-find': {
      if (!anchor) break;
      const firstHex = normalizeHex(anchor.hex).toLowerCase();
      const rest = active
        .slice(1)
        .map((pt) => `[${pt.x - anchor.x},${pt.y - anchor.y},"#${normalizeHex(pt.hex).toLowerCase()}"]`);
      const clampedSim = Math.max(0, Math.min(1, Number.isFinite(input.sim) ? input.sim : 0.9));
      const threshold = Math.round(255 - 255 * clampedSim + 1e-9);
      // Matches SGH Range.ToStr(1): x, y, right - left, bottom - top
      code = `"#${firstHex}",[${rest.join(',')}],{region:[${x1},${y1},${x2 - x1},${y2 - y1}],threshold:[${threshold}]}`;
      break;
    }

    case 'sgh-ec-find': {
      if (!anchor) break;
      const fmt = (pt: ColorPoint) => {
        const hex = normalizeHex(pt.hex).toLowerCase();
        const off = resolveSghOffset(pt, input.defaultCast);
        return off === '000000' ? `0x${hex}` : `0x${hex}-0x${off}`;
      };
      const rest = active.slice(1).map((pt) => `${pt.x - anchor.x}|${pt.y - anchor.y}|${fmt(pt)}`);
      code = `"${fmt(anchor)}","${rest.join(',')}",${sim},${x1},${y1},${x2},${y2}`;
      break;
    }

    case 'sgh-diy': {
      if (active.length === 0) break;
      code = generateSghDiy(active, input.defaultCast, `${x1},${y1},${x2},${y2}`, input.diyFormat);
      break;
    }

    case 'sgh-anchors-cmp': {
      if (!anchor) break;
      const devW = Math.round(anchor.devWidth ?? input.devWidth ?? input.imageWidth ?? 0);
      const devH = Math.round(anchor.devHeight ?? input.devHeight ?? input.imageHeight ?? 0);
      const parts = active.map((pt) => {
        const kind = pt.anchor ?? assignAnchorKind(pt.x, devW);
        const enumName = kind === 'R' ? 'Anchors.Right' : kind === 'C' ? 'Anchors.Center' : 'Anchors.Left';
        const rgb = hexToRgb(pt.hex);
        return `{${enumName},${pt.x},${pt.y},${rgbToJavaByte(rgb.r)},${rgbToJavaByte(rgb.g)},${rgbToJavaByte(rgb.b)}}`;
      });
      code = `${devW},${devH},{${parts.join(',')}}`;
      break;
    }

    case 'sgh-anchors-str': {
      if (!anchor) break;
      const devW = Math.round(anchor.devWidth ?? input.devWidth ?? input.imageWidth ?? 0);
      const parts = active.map((pt) => {
        const kind = pt.anchor ?? assignAnchorKind(pt.x, devW);
        return `${kind}|${pt.x}|${pt.y}|${normalizeHex(pt.hex).toLowerCase()}`;
      });
      code = `"${parts.join(',')}"`;
      break;
    }

    case 'coords-only':
      code = anchor
        ? `区域: ${x1}, ${y1}, ${x2}, ${y2} (${w}x${h})\n锚点: ${anchor.x}, ${anchor.y}  颜色: 0x${normalizeHex(anchor.hex)}  特征串: "${feature}"`
        : `区域: ${x1}, ${y1}, ${x2}, ${y2} (${w}x${h})`;
      break;

    case 'custom': {
      const tpl =
        input.customTemplate?.trim() ||
        'local x, y = findFeature({{x1}}, {{y1}}, {{x2}}, {{y2}}, "{{feature}}", {{sim}}, {{orderConst}})';
      const vars: Record<string, string> = {
        name,
        x1: String(x1),
        y1: String(y1),
        x2: String(x2),
        y2: String(y2),
        w: String(w),
        h: String(h),
        firstColor,
        feature,
        absFeature,
        lrOffsets,
        sim,
        order: String(input.order),
        orderConst,
        image: imgFile,
      };
      code = tpl.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? '');
      break;
    }
  }

  return { code, feature, absFeature, firstColor, lrOffsets, warnings };
}
