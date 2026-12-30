/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/autoLua2.css';
import { $, Dimension, addDisposableListener, append, clearNode } from '../../../../base/browser/dom.js';
import { Action, IAction, Separator } from '../../../../base/common/actions.js';
import { IntervalTimer } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IDialogService, IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { luaQuote } from '../../../../platform/autolua2/common/luaString.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import {
	buildFeatureStrings,
	formatPointColor,
	generateVisionCode,
	isAnchorFormat,
	isCompareFormat,
	isSghFormat,
} from '../common/visionCodegen.js';
import {
	anchorsCompareColor,
	assignAnchorKind,
	buildColorMaskOverlay,
	buildLazyManFoldedFeature,
	clampRect,
	colorDescribeError,
	computeAutoRange,
	computeMergedOffset,
	computePixelStability,
	diffImages,
	findColor,
	findFeature,
	formatRangeText,
	getColorCount,
	hexToRgb,
	isColor,
	isFeature,
	isRectInBounds,
	isValidHex6,
	normalizeHex,
	normalizeLazyManRegion,
	parseFeatureString,
	parseRangeText,
	rgbToHex,
	rgbToHsv,
	sanitizeLazyManColorDesc,
	sghCompareColor,
	sghFindMultiColor,
	simToLazyManChannelTol,
} from '../common/visionMatcher.js';
import { parseColorSnippet } from '../common/visionParser.js';
import {
	AnchorKind,
	CodeFormat,
	ColorAssistantPrefs,
	ColorPoint,
	DEFAULT_SGH_DIY_FORMAT,
	FIND_ORDER_OPTIONS,
	FeatureMatchResult,
	FindOrder,
	Rect,
	RgbaImage,
	SavedFeatureEntry,
	SghDiyFormatConfig,
} from '../common/visionTypes.js';
import { errorMessage } from './autoLua2DomHelpers.js';
import { IAutoLua2WorkbenchService, IRemoteMatchTestResult, baseNameFsPath, joinFsPath, toFileUri } from './autoLua2Service.js';
import { ColorAssistantEditorInput, IColorAssistantOpenRequest } from './colorAssistantEditorInput.js';

interface LoadedImage {
	id: string;
	name: string;
	/** Lazily generated small thumbnail data URL for the filmstrip (never stores full-res dataUrl). */
	thumbUrl?: string;
	width: number;
	height: number;
	canvas: HTMLCanvasElement;
	/** Lazily extracted RGBA pixel buffer; cached only for the active image to bound memory usage. */
	rgba?: RgbaImage;
}

type ToolKind = 'pick' | 'rect' | 'crop' | 'pan' | 'remote';
type HandleKind = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'move';

interface DragState {
	kind: 'pan' | 'rect-new' | 'rect-edit' | 'crop' | 'pick-or-rect' | 'remote';
	startClientX: number;
	startClientY: number;
	startPanX: number;
	startPanY: number;
	startImgX: number;
	startImgY: number;
	startTimeMs?: number;
	curImgX?: number;
	curImgY?: number;
	draggingRect?: boolean;
	origRect?: Rect;
	handle?: HandleKind;
}

const PREFS_STORAGE_KEY = 'autolua2.colorAssistant.sghPrefs';
const MAX_HISTORY = 20;
const MAX_HISTORY_BYTES = 128 * 1024 * 1024;
const THUMB_MAX_W = 164;
const THUMB_MAX_H = 88;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 32;
const LOUPE_CELLS = 15;
const LOUPE_HALF = 7;
const LOUPE_STRIDE = 16; // 15px pixel + 1px gridline -> 241x241 (matches SGH LoupeWriteBitmap)
const LOUPE_SIZE = LOUPE_CELLS * LOUPE_STRIDE + 1;
const SIM_PRESETS = [100, 95, 90, 85, 80] as const;
const OFFSET_PRESETS = ['000000', '050505', '101010', '151515', '202020', '303030'] as const;
const PIN_COLORS = ['#e5b546', '#4ec9b0', '#569cd6', '#c586c0', '#ce9178', '#9cdcfe', '#b5cea8', '#f48771', '#dcdcaa'];
const STABILITY_STYLE: Record<0 | 1 | 2, { color: string; label: string; tip: string }> = {
	0: { color: '#DC143C', label: '边', tip: '周围 3×3 存在色差（边缘/易抖动）' },
	1: { color: '#F9B11A', label: '中', tip: '3×3 纯色，5×5 存在色差' },
	2: { color: '#6EB814', label: '稳', tip: '5×5 均为纯色（推荐取点）' },
};
const VALID_FORMATS = new Set<CodeFormat>([
	'autolua2-findFeature', 'autolua2-findFeature-tap', 'autolua2-isFeature',
	'autolua2-findColor', 'autolua2-isColor', 'autolua2-getColorCount',
	'lazyman-table', 'autolua2-ocr', 'autolua2-ocr-line', 'autolua2-findImage',
	'sgh-cmpcolor', 'sgh-dm-find', 'sgh-aj-find', 'sgh-aj-cmp',
	'sgh-cd-find', 'sgh-cd-cmp', 'sgh-autojs-find', 'sgh-ec-find',
	'sgh-diy', 'sgh-anchors-cmp', 'sgh-anchors-str',
	'coords-only', 'custom',
]);
const SAMPLE_DIY_POINTS: ColorPoint[] = [
	{ id: 's0', x: 100, y: 200, hex: 'FF4081', cast: '101010', enabled: true },
	{ id: 's1', x: 120, y: 215, hex: '38BDF8', cast: '000000', enabled: true },
];

function isRectOnlyFormat(fmt: CodeFormat): boolean {
	return fmt === 'autolua2-ocr' || fmt === 'autolua2-ocr-line' || fmt === 'autolua2-findImage' || fmt === 'coords-only' || fmt === 'custom';
}

function normalizeRect(r: Rect): Rect {
	return {
		x1: Math.round(Math.min(r.x1, r.x2)),
		y1: Math.round(Math.min(r.y1, r.y2)),
		x2: Math.round(Math.max(r.x1, r.x2)),
		y2: Math.round(Math.max(r.y1, r.y2)),
	};
}

function makeOffscreen(doc: Document, width: number, height: number, pixels?: Uint8ClampedArray): HTMLCanvasElement {
	const c = doc.createElement('canvas');
	c.width = width;
	c.height = height;
	if (pixels) {
		const ctx = c.getContext('2d');
		if (ctx) {
			ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
		}
	}
	return c;
}

function mkBtn(text: string, cls: string, title?: string): HTMLButtonElement {
	const b = $(`button.al2-btn${cls}`, title ? { title } : undefined) as HTMLButtonElement;
	b.textContent = text;
	return b;
}

function mkOpt(value: string, text: string): HTMLOptionElement {
	const o = $('option', { value }) as HTMLOptionElement;
	o.textContent = text;
	return o;
}

function drawTeardropPin(ctx: CanvasRenderingContext2D, tipX: number, tipY: number): void {
	const h = 30;
	const r = 10.5;
	const cy = tipY - h + r;
	ctx.save();
	ctx.shadowColor = 'rgba(0,0,0,0.65)';
	ctx.shadowBlur = 5;
	ctx.shadowOffsetY = 2;
	ctx.fillStyle = '#e53935';
	ctx.strokeStyle = '#ffffff';
	ctx.lineWidth = 1.8;
	ctx.beginPath();
	ctx.arc(tipX, cy, r, Math.PI * 0.82, Math.PI * 0.18, false);
	ctx.quadraticCurveTo(tipX + r * 0.72, cy + r * 1.15, tipX, tipY);
	ctx.quadraticCurveTo(tipX - r * 0.72, cy + r * 1.15, tipX + Math.cos(Math.PI * 0.82) * r, cy + Math.sin(Math.PI * 0.82) * r);
	ctx.closePath();
	ctx.fill();
	ctx.shadowColor = 'transparent';
	ctx.stroke();
	ctx.fillStyle = '#ffffff';
	ctx.beginPath();
	ctx.arc(tipX, cy, 4, 0, Math.PI * 2);
	ctx.fill();
	ctx.restore();
}

export class ColorAssistantEditorPane extends EditorPane {

	static readonly ID = 'workbench.editor.autolua2.colorAssistant';

	private readonly prefStorage: IStorageService;

	private shell!: HTMLElement;
	// Left control rail (SGH Panel_1)
	private deviceSelect!: HTMLSelectElement;
	private btnCapture!: HTMLButtonElement;
	private simPresetSelect!: HTMLSelectElement;
	private simInput!: HTMLInputElement;
	private resultInput!: HTMLInputElement;
	private formatSelect!: HTMLSelectElement;
	private anchorBaseRow!: HTMLElement;
	private devWidthInput!: HTMLInputElement;
	private devHeightInput!: HTMLInputElement;
	private rangeInput!: HTMLInputElement;
	private btnRangeAuto!: HTMLButtonElement;
	private warningsBox!: HTMLElement;
	private codeOutput!: HTMLTextAreaElement;

	// Center stage (SGH Panel_2)
	private btnLiveMirror!: HTMLButtonElement;
	private remoteBar!: HTMLElement;
	private autoRefreshSelect!: HTMLSelectElement;
	private readonly toolBtns = new Map<ToolKind, HTMLButtonElement>();
	private zoomLabel!: HTMLSpanElement;
	private btnGrid!: HTMLButtonElement;
	private btnMask!: HTMLButtonElement;
	private btnShowPoints!: HTMLButtonElement;
	private diffSelect!: HTMLSelectElement;
	private diffTolInput!: HTMLInputElement;
	private projectBadge!: HTMLSpanElement;
	private canvasWrap!: HTMLElement;
	private mainCanvas!: HTMLCanvasElement;
	private mainCtx!: CanvasRenderingContext2D;
	private emptyHint!: HTMLElement;
	private loupe!: HTMLElement;
	private loupeCanvas!: HTMLCanvasElement;
	private loupeCtx!: CanvasRenderingContext2D;
	private loupeXEl!: HTMLSpanElement;
	private loupeYEl!: HTMLSpanElement;
	private loupeSwatch!: HTMLSpanElement;
	private loupeHexEl!: HTMLSpanElement;
	private loupeStabEl!: HTMLSpanElement;
	private cropBar!: HTMLElement;
	private cropInfo!: HTMLSpanElement;
	private cropTransparentCheck!: HTMLInputElement;
	private cursorStatus!: HTMLSpanElement;
	private imageStatus!: HTMLSpanElement;
	private captureStatus!: HTMLSpanElement;
	private filmstrip!: HTMLElement;

	// Right inspector (SGH Panel_3)
	private rightPanel!: HTMLElement;
	private readonly tabBtns = new Map<'pick' | 'test' | 'ocr' | 'library', HTMLButtonElement>();
	private readonly tabBodies = new Map<'pick' | 'test' | 'ocr' | 'library', HTMLElement>();
	private ptCountTab!: HTMLSpanElement;
	private libCount!: HTMLSpanElement;
	private featNameInput!: HTMLInputElement;
	private orderSelect!: HTMLSelectElement;
	private btnToggleOffsetCol!: HTMLButtonElement;
	private tableWrap!: HTMLElement;
	private thAnchor!: HTMLTableCellElement;
	private thOffset!: HTMLTableCellElement;
	private pointsTbody!: HTMLTableSectionElement;
	private pointsEmptyEl!: HTMLElement;
	private ptEditor!: HTMLElement;
	private ptEditorTitle!: HTMLSpanElement;
	private ptEditorHex!: HTMLInputElement;
	private ptEditorCast!: HTMLInputElement;
	private ptEditorNeg!: HTMLInputElement;
	private ptEditorAlts!: HTMLInputElement;

	// Test & parse tab
	private parseInput!: HTMLTextAreaElement;
	private parseStatus!: HTMLSpanElement;
	private chkIsFeature255!: HTMLInputElement;
	private matchSummary!: HTMLElement;
	private matchHits!: HTMLElement;
	private matchPoints!: HTMLElement;
	private batchResults!: HTMLElement;
	private ocrPadInput!: HTMLInputElement;
	private ocrPadColorInput!: HTMLInputElement;
	private templateNameInput!: HTMLInputElement;
	private templateThumb!: HTMLImageElement;
	private remoteResult!: HTMLElement;

	// OCR test tab (MNN PP-OCRv6-tiny)
	private ocrRoiLabel!: HTMLSpanElement;
	private ocrModeSelect!: HTMLSelectElement;
	private ocrTabPadInput!: HTMLInputElement;
	private ocrTabSmartPadCheck!: HTMLInputElement;
	private ocrTabPadColorInput!: HTMLInputElement;
	private ocrAssertInput!: HTMLInputElement;
	private ocrAssertBadge!: HTMLSpanElement;
	private btnOcrCanvas!: HTMLButtonElement;
	private btnOcrLive!: HTMLButtonElement;
	private ocrStatusEl!: HTMLElement;
	private ocrJoinedOutput!: HTMLTextAreaElement;
	private ocrBoxList!: HTMLElement;

	// Library tab
	private libSearch!: HTMLInputElement;
	private libraryList!: HTMLElement;

	// Modals & toast
	private configModal!: HTMLElement;
	private cfgOffsetHide!: HTMLInputElement;
	private cfgOffsetShow!: HTMLInputElement;
	private cfgBrushColor!: HTMLInputElement;
	private cfgBrushCheck!: HTMLInputElement;
	private cfgAllOffset!: HTMLInputElement;
	private cfgAutoPad!: HTMLInputElement;
	private cfgAutoGen!: HTMLInputElement;
	private cfgDiyMode!: HTMLSelectElement;
	private cfgDiyStart!: HTMLInputElement;
	private cfgDiyBgr!: HTMLInputElement;
	private cfgDiyParent!: HTMLInputElement;
	private cfgDiyChild!: HTMLInputElement;
	private cfgDiyColorPrefix!: HTMLInputElement;
	private cfgDiyRange!: HTMLSelectElement;
	private cfgDiyPoint!: HTMLSelectElement;
	private cfgDiyPrefix!: HTMLInputElement;
	private cfgDiySuffix!: HTMLInputElement;
	private cfgDiyPreview!: HTMLPreElement;

	private offsetModal!: HTMLElement;
	private offsetModalDesc!: HTMLDivElement;
	private offsetModalInput!: HTMLInputElement;
	private offsetTargetId = '';

	private helpOverlay!: HTMLElement;
	private toastEl!: HTMLElement;

	// State
	private prefs!: ColorAssistantPrefs;
	private hasStoredPrefs = false;
	private images: LoadedImage[] = [];
	private activeImageId = '';
	private diffImageId = '';
	private diffTol = 8;
	private diffCache: { key: string; canvas: HTMLCanvasElement } | null = null;
	private maskEnabled = false;
	private maskCache: { key: string; canvas: HTMLCanvasElement } | null = null;
	private gridForced = false;
	private showPoints = true;
	private hidePointsForMatchResult = false;
	private activeTab: 'pick' | 'test' | 'ocr' | 'library' = 'pick';
	private tool: ToolKind = 'pick';
	private spaceHeld = false;
	private zoom = 1;
	private panX = 0;
	private panY = 0;
	private viewWidth = 1;
	private viewHeight = 1;
	private points: ColorPoint[] = [];
	private undoStack: ColorPoint[][] = [];
	private redoStack: ColorPoint[][] = [];
	private selectedPointId = '';
	private rect: Rect = { x1: 0, y1: 0, x2: 0, y2: 0 };
	private rangeManual = false;
	private cropRect: Rect | null = null;
	private kbAnchor: { kind: 'rect' | 'crop'; x: number; y: number } | null = null;
	private cursorFromKeyboard = false;
	private lastMatch: FeatureMatchResult | null = null;
	private lastMatchFromTest = false;
	private lastMatchFormat: CodeFormat | undefined;
	private selectedHitIndex = 0;
	private featureLibrary: SavedFeatureEntry[] = [];
	private cursor: { x: number; y: number } | null = null;
	private lastClientPos: { x: number; y: number } | null = null;
	private readonly autoRefreshTimer = this._register(new IntervalTimer());
	private readonly filmstripDisposables = this._register(new DisposableStore());
	private autoRefreshMs = 0;
	private editorVisible = true;
	private liveMirrorActive = false;
	private liveMirrorToken = 0;
	private remoteOcrBoxes: Array<{ label: string; x: number; y: number; w: number; h: number }> = [];
	private highlightedOcrIdx = -1;
	private ocrRunning = false;
	private remoteImageHit: { x: number; y: number; w: number; h: number } | null = null;
	private toastTimer: number | null = null;
	private targetDeviceId: string | undefined;
	private activeFeatureId = '';
	private templateImageName = '';
	private lastFeature = '';
	private drag: DragState | null = null;
	private rafId = 0;
	private nextPointSeq = 1;
	private capturing = false;
	private resizeObserver: ResizeObserver | undefined;
	private startupHintShown = false;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IAutoLua2WorkbenchService private readonly service: IAutoLua2WorkbenchService,
		@IClipboardService private readonly clipboardService: IClipboardService,
		@ICommandService private readonly commandService: ICommandService,
		@IContextMenuService private readonly contextMenuService: IContextMenuService,
		@IFileDialogService private readonly fileDialogService: IFileDialogService,
		@IDialogService private readonly dialogService: IDialogService,
		@INotificationService private readonly notificationService: INotificationService,
	) {
		super(ColorAssistantEditorPane.ID, group, telemetryService, themeService, storageService);
		this.prefStorage = storageService;
	}

	private loadPrefs(): void {
		const defaults = this.service.getColorAssistantDefaults();
		const fallbackOffset = isValidHex6(defaults.cast) ? defaults.cast.trim().toUpperCase() : '000000';
		const base: ColorAssistantPrefs = {
			sim: Number.isFinite(defaults.sim) ? Math.max(0, Math.min(1, defaults.sim)) : 0.9,
			format: 'autolua2-findFeature',
			showOffsetColumn: false,
			brushMode: 0,
			allOffset: fallbackOffset,
			autoRangePad: 25,
			autoGenerate: true,
			showPoints: true,
			rightPanelWidth: 360,
			diyFormat: { ...DEFAULT_SGH_DIY_FORMAT },
		};
		const raw = this.prefStorage.get(PREFS_STORAGE_KEY, StorageScope.APPLICATION);
		if (!raw) {
			this.prefs = base;
			this.hasStoredPrefs = false;
			return;
		}
		try {
			const parsed = JSON.parse(raw) as Partial<ColorAssistantPrefs>;
			this.hasStoredPrefs = true;
			this.prefs = {
				sim: typeof parsed.sim === 'number' && Number.isFinite(parsed.sim) ? Math.max(0, Math.min(1, parsed.sim)) : base.sim,
				format: parsed.format && VALID_FORMATS.has(parsed.format) ? parsed.format : base.format,
				showOffsetColumn: Boolean(parsed.showOffsetColumn),
				brushMode: parsed.brushMode === 1 ? 1 : 0,
				allOffset: typeof parsed.allOffset === 'string' && isValidHex6(parsed.allOffset) ? parsed.allOffset.trim().toUpperCase() : base.allOffset,
				autoRangePad: typeof parsed.autoRangePad === 'number' && Number.isFinite(parsed.autoRangePad) ? Math.max(0, Math.min(2000, Math.round(parsed.autoRangePad))) : 25,
				autoGenerate: parsed.autoGenerate !== false,
				showPoints: parsed.showPoints !== false,
				rightPanelWidth: typeof parsed.rightPanelWidth === 'number' && Number.isFinite(parsed.rightPanelWidth) ? Math.max(260, Math.min(620, Math.round(parsed.rightPanelWidth))) : 360,
				diyFormat: {
					...DEFAULT_SGH_DIY_FORMAT,
					...(parsed.diyFormat ?? {}),
					colorMode: parsed.diyFormat?.colorMode === 1 ? 1 : 0,
					range: [-1, 0, 1, 2].includes(parsed.diyFormat?.range as number) ? (parsed.diyFormat!.range as -1 | 0 | 1 | 2) : DEFAULT_SGH_DIY_FORMAT.range,
					point: [-1, 0, 1, 2].includes(parsed.diyFormat?.point as number) ? (parsed.diyFormat!.point as -1 | 0 | 1 | 2) : DEFAULT_SGH_DIY_FORMAT.point,
				},
			};
		} catch {
			this.prefs = base;
			this.hasStoredPrefs = false;
		}
	}

	private savePrefs(): void {
		this.hasStoredPrefs = true;
		this.prefStorage.store(PREFS_STORAGE_KEY, JSON.stringify(this.prefs), StorageScope.APPLICATION, StorageTarget.USER);
	}

	protected override createEditor(parent: HTMLElement): void {
		this.loadPrefs();
		this.showPoints = this.prefs.showPoints;
		this.shell = append(parent, $('.al2-ca-shell', { tabindex: '-1' }));

		const ws = append(this.shell, $('.al2-ca-workspace'));
		this.buildLeftPanel(ws);
		this.buildCenterStage(ws);
		this.buildSplitter(ws);
		this.buildRightPanel(ws);

		this.buildConfigModal();
		this.buildOffsetModal();
		this.buildHelpOverlay();
		this.toastEl = append(this.shell, $('.al2-ca-toast.hidden'));

		this.applyPrefsToUi();
		this.bindEvents();
		this.syncHostState();
		void this.reloadFeatureLibrary();
		this.renderPointsList();
		this.syncColumnVisibility();
		this.syncShowPointsButton();
		this.renderFilmstrip();
		this.maybeRegenerateCode();

		this._register(this.service.onDidChange(() => {
			this.syncHostState();
			void this.reloadFeatureLibrary();
		}));
		this._register(this.service.onDidColorAssistantRequest(req => this.applyRequest(req)));

		if (!this.startupHintShown) {
			this.startupHintShown = true;
			this.showToast('F2 更改配置 · F6 截图 · 按住左键拖选范围 · ? 查看快捷键', 'info', 4000);
		}
	}

	private applyPrefsToUi(): void {
		this.setSimValue(this.prefs.sim, false);
		this.formatSelect.value = this.prefs.format;
		this.orderSelect.value = String(this.service.getColorAssistantDefaults().order);
		this.rightPanel.style.width = `${this.prefs.rightPanelWidth}px`;
		this.btnToggleOffsetCol.classList.toggle('active', this.prefs.showOffsetColumn);
		this.syncColumnVisibility();
	}

	private buildLeftPanel(ws: HTMLElement): void {
		const left = append(ws, $('.al2-ca-left'));

		// Device selector + refresh & add buttons (replaces SGH EmulatorOptions)
		const devField = append(left, $('.al2-ca-field'));
		append(devField, $('label.al2-ca-lbl')).textContent = '设备 / 模拟器';
		const devRow = append(devField, $('.al2-row'));
		this.deviceSelect = append(devRow, $('select.al2-inp.al2-flex1', { title: '选择目标设备' })) as HTMLSelectElement;
		const btnRefresh = append(devRow, mkBtn('', '.icon.xs', '刷新 ADB 设备列表'));
		append(btnRefresh, $('span.codicon.codicon-refresh'));
		btnRefresh.addEventListener('click', () => void this.commandService.executeCommand('autolua2.device.refresh'));
		const btnAddDev = append(devRow, mkBtn('', '.icon.xs', '添加 TCP / 无线 ADB 设备'));
		append(btnAddDev, $('span.codicon.codicon-add'));
		btnAddDev.addEventListener('click', () => void this.commandService.executeCommand('autolua2.device.add'));

		// Primary action stack (exact SGH Panel_1 order)
		this.btnCapture = append(left, mkBtn('截图', '.primary.al2-ca-lbtn', '从设备截取当前画面 (F6)'));
		append(left, mkBtn('载入', '.al2-ca-lbtn', '导入本地图片（也支持拖拽或 Ctrl+V）')).addEventListener('click', () => void this.importImages());
		append(left, mkBtn('保存', '.al2-ca-lbtn', '保存当前完整截图为 PNG')).addEventListener('click', () => void this.saveActiveImage());
		append(left, mkBtn('右转', '.al2-ca-lbtn', '顺时针旋转 90° (R)')).addEventListener('click', () => { this.rotateActiveImage90(); this.focusCanvas(); });
		append(left, mkBtn('测试', '.al2-ca-lbtn', '在当前图像上执行匹配测试 (T)')).addEventListener('click', () => this.runLocalTest(false));
		append(left, mkBtn('OCR', '.al2-ca-lbtn', '打开 MNN PP-OCRv6-tiny OCR 测试面板')).addEventListener('click', () => { this.switchTab('ocr'); this.updateOcrRoiLabel(); });

		// Similarity (SGH 100/95/90/85/80 preset + exact 0..1 numeric)
		const simField = append(left, $('.al2-ca-field'));
		append(simField, $('label.al2-ca-lbl')).textContent = '相似度';
		const simRow = append(simField, $('.al2-row'));
		this.simPresetSelect = append(simRow, $('select.al2-inp', { title: '快速选择相似度 (百分制)' })) as HTMLSelectElement;
		this.simPresetSelect.style.width = '68px';
		for (const p of SIM_PRESETS) {
			append(this.simPresetSelect, mkOpt(String(p), String(p)));
		}
		append(this.simPresetSelect, mkOpt('custom', '自定义'));
		this.simInput = append(simRow, $('input.al2-inp.al2-mono.al2-flex1', { type: 'number', min: '0', max: '1', step: '0.01', value: '0.9', title: '精确相似度 (0.00 ~ 1.00)' })) as HTMLInputElement;

		// Return value (SGH Result)
		const resField = append(left, $('.al2-ca-field'));
		append(resField, $('label.al2-ca-lbl')).textContent = '返回值';
		this.resultInput = append(resField, $('input.al2-inp.al2-mono.al2-ca-result', { type: 'text', readonly: 'true', placeholder: '-', title: '双击复制返回值' })) as HTMLInputElement;
		this.resultInput.addEventListener('dblclick', () => {
			if (this.resultInput.value) { void this.copyText(this.resultInput.value, '已复制返回值'); }
		});

		// Format selector (grouped: AutoLua2 & SGH formats)
		const fmtField = append(left, $('.al2-ca-field'));
		append(fmtField, $('label.al2-ca-lbl')).textContent = '格式';
		this.formatSelect = append(fmtField, $('select.al2-inp', { title: '选择代码生成格式' })) as HTMLSelectElement;
		const addGroup = (label: string, items: Array<[CodeFormat, string]>) => {
			const g = append(this.formatSelect, $('optgroup', { label }));
			for (const [v, t] of items) { append(g, mkOpt(v, t)); }
		};
		addGroup('AutoLua2 / 懒人精灵', [
			['autolua2-findFeature', 'AutoLua2 多点找色'],
			['autolua2-findFeature-tap', 'AutoLua2 找色并点击'],
			['autolua2-isFeature', 'AutoLua2 多点比色'],
			['autolua2-findColor', 'AutoLua2 单色找色'],
			['autolua2-isColor', 'AutoLua2 单点比色'],
			['autolua2-getColorCount', 'AutoLua2 颜色计数'],
			['lazyman-table', '懒人精灵找色表'],
			['autolua2-ocr', 'AutoLua2 OCR 识别'],
			['autolua2-ocr-line', 'AutoLua2 极速单行 OCR'],
			['autolua2-findImage', 'AutoLua2 找图'],
		]);
		addGroup('ScriptGraphicHelper 格式', [
			['sgh-cmpcolor', '多点比色格式'],
			['sgh-dm-find', '大漠/乐玩找色格式'],
			['sgh-aj-find', '按键多点找色格式'],
			['sgh-aj-cmp', '按键多点比色格式'],
			['sgh-cd-find', '触动多点找色格式'],
			['sgh-cd-cmp', '触动多点比色格式'],
			['sgh-autojs-find', 'AJ多点找色格式'],
			['sgh-ec-find', 'EC多点找色格式'],
			['sgh-diy', '自定义格式 (DiyFormat)'],
			['sgh-anchors-cmp', '锚点多点比色格式'],
			['sgh-anchors-str', '锚点比色串 (L|x|y|rgb)'],
		]);
		addGroup('其他', [
			['coords-only', '仅坐标与特征串'],
			['custom', '自定义模板 (设置)'],
		]);

		// Anchor base resolution (shown only when anchor format is selected)
		this.anchorBaseRow = append(left, $('.al2-ca-field.hidden'));
		append(this.anchorBaseRow, $('label.al2-ca-lbl')).textContent = '基准分辨率 (锚点)';
		const baseRow = append(this.anchorBaseRow, $('.al2-row'));
		this.devWidthInput = append(baseRow, $('input.al2-inp.al2-mono.al2-flex1', { type: 'number', min: '1', placeholder: '宽', title: '取色基准宽度' })) as HTMLInputElement;
		append(baseRow, $('span.al2-muted')).textContent = '×';
		this.devHeightInput = append(baseRow, $('input.al2-inp.al2-mono.al2-flex1', { type: 'number', min: '1', placeholder: '高', title: '取色基准高度' })) as HTMLInputElement;
		append(baseRow, mkBtn('当前', '.xs', '设为当前图片分辨率并回填所有点')).addEventListener('click', () => {
			const img = this.getActiveImage();
			if (!img) { return; }
			this.devWidthInput.value = String(img.width);
			this.devHeightInput.value = String(img.height);
			for (const pt of this.points) {
				pt.devWidth = img.width;
				pt.devHeight = img.height;
				pt.anchor = assignAnchorKind(pt.x, img.width);
			}
			this.renderPointsList();
			this.maybeRegenerateCode();
			this.showToast(`基准分辨率已设为 ${img.width}×${img.height}`);
		});

		// Unified Range input (SGH x1,y1,x2,y2 / m,x1,y1,x2,y2) + quick chips
		const rangeField = append(left, $('.al2-ca-field'));
		append(rangeField, $('label.al2-ca-lbl')).textContent = '范围';
		this.rangeInput = append(rangeField, $('input.al2-inp.al2-mono', { type: 'text', placeholder: '自动 / m,x1,y1,x2,y2', title: 'x1,y1,x2,y2 为自动范围；加前缀 m, 为手动锁定范围' })) as HTMLInputElement;
		const rChips = append(rangeField, $('.al2-ca-chips'));
		this.btnRangeAuto = append(rChips, mkBtn('自动', '.xs.active', '按点集外接框自动外扩'));
		this.btnRangeAuto.addEventListener('click', () => {
			this.rangeManual = false;
			this.syncRangeInput();
			this.maybeRegenerateCode();
			this.scheduleRender();
		});
		append(rChips, mkBtn('全屏', '.xs', '锁定为全屏范围 (F)')).addEventListener('click', () => this.setFullScreenRect());
		append(rChips, mkBtn('紧贴', '.xs', '紧贴点集 (B)')).addEventListener('click', () => this.tightRoi(0));
		append(rChips, mkBtn('+25', '.xs', '点集外扩 25px (Shift+B)')).addEventListener('click', () => this.tightRoi(25));
		append(rChips, mkBtn('+50', '.xs', '点集外扩 50px')).addEventListener('click', () => this.tightRoi(50));

		// Generate + multiline output
		append(left, mkBtn('生成', '.al2-ca-lbtn', '按当前格式与范围生成代码')).addEventListener('click', () => this.generateCodeNow());

		const outField = append(left, $('.al2-ca-field.al2-ca-out-field'));
		append(outField, $('label.al2-ca-lbl')).textContent = '生成字符串';
		this.warningsBox = append(outField, $('.al2-warnings.hidden'));
		this.codeOutput = append(outField, $('textarea.al2-code-box.al2-mono.al2-ca-code', { readonly: 'true', placeholder: '取色后点击「生成」' })) as HTMLTextAreaElement;

		// Copy / Insert / Save / Remote / Clear / Config
		append(left, mkBtn('复制', '.primary.al2-ca-lbtn', '复制生成的代码 (C)')).addEventListener('click', () => void this.copyCode(this.codeOutput.value));
		const row2 = append(left, $('.al2-ca-lgrid'));
		append(row2, mkBtn('插入', '.xs', '插入到上一个 Lua 编辑器 (Ctrl+Enter)')).addEventListener('click', () => void this.insertCode(this.codeOutput.value));
		append(row2, mkBtn('存库', '.xs', '保存到特征库 (Ctrl+S)')).addEventListener('click', () => void this.saveCurrentFeature());
		const row3 = append(left, $('.al2-ca-lgrid'));
		append(row3, mkBtn('真机', '.xs', '在已连接设备上执行真机匹配 (Shift+T)')).addEventListener('click', () => { this.switchTab('test'); void this.runRemoteTest(); });
		append(row3, mkBtn('点击', '.xs', '在设备上点击命中点或锚点')).addEventListener('click', () => void this.runRemoteTap());
		append(left, mkBtn('清空', '.al2-ca-lbtn', '渐进清空：输出 → 列表 → 刷新设备')).addEventListener('click', () => void this.progressiveClear());
		append(left, mkBtn('配置 (F2)', '.al2-ca-lbtn', '打开配置与自定义格式 (F2)')).addEventListener('click', () => this.openConfigModal());
	}

	private buildCenterStage(ws: HTMLElement): void {
		const stage = append(ws, $('.al2-ca-stage'));

		// Slim top utility bar (keeps canvas tools accessible without cluttering left rail)
		const tb = append(stage, $('.al2-ca-toolbar'));
		const gTools = append(tb, $('.al2-ca-group'));
		const tools: Array<[ToolKind, string, string]> = [
			['pick', '取点', '取点取色；按住左键拖拽可直接框选范围 (Q)'],
			['rect', '框选', '框选/拖拽编辑查找区域 ROI (W)'],
			['crop', '裁图', '裁剪并保存 PNG 模板图 (E)'],
			['pan', '平移', '抓手平移画布 (H / 空格拖拽 / 中键)'],
			['remote', '遥控', '直接点击或拖拽滑动控制设备（无需确认框）(K)'],
		];
		for (const [kind, lbl, tip] of tools) {
			const b = append(gTools, mkBtn(lbl, `.xs${kind === 'pick' ? '.active' : ''}`, tip));
			b.addEventListener('click', () => this.setTool(kind));
			this.toolBtns.set(kind, b);
		}

		append(tb, $('.al2-ca-sep'));
		const gZoom = append(tb, $('.al2-ca-group'));
		append(gZoom, mkBtn('−', '.icon.xs', '缩小 (-)')).addEventListener('click', () => { this.setZoomAroundCursor(1 / 1.3); this.focusCanvas(); });
		this.zoomLabel = append(gZoom, $('span.al2-mono.al2-ca-zoom')) as HTMLSpanElement;
		this.zoomLabel.textContent = '100%';
		append(gZoom, mkBtn('+', '.icon.xs', '放大 (+)')).addEventListener('click', () => { this.setZoomAroundCursor(1.3); this.focusCanvas(); });
		append(gZoom, mkBtn('适应', '.xs', '适应窗口 (0)')).addEventListener('click', () => { this.fitImageToView(); this.focusCanvas(); });

		append(tb, $('.al2-ca-sep'));
		const gView = append(tb, $('.al2-ca-group'));
		this.btnGrid = append(gView, mkBtn('网格', '.xs', '切换像素网格 (G)'));
		this.btnMask = append(gView, mkBtn('掩码', '.xs', '色域掩码预览 (M)'));
		this.btnShowPoints = append(gView, mkBtn('点位', '.xs.active', '隐藏已选取点 (P)'));

		append(tb, $('.al2-ca-sep'));
		const gExtra = append(tb, $('.al2-ca-group'));
		this.btnLiveMirror = append(gExtra, mkBtn('实时投屏', '.xs', '自适应 JPEG 连续推流（单帧在途背压，不占用历史）'));
		this.btnLiveMirror.addEventListener('click', () => this.toggleLiveMirror());
		this.autoRefreshSelect = append(gExtra, $('select.al2-inp.al2-ca-mini-inp', { title: '定时刷新截图' })) as HTMLSelectElement;
		for (const [v, t] of [['0', '刷新:关'], ['1000', '1s'], ['2000', '2s'], ['5000', '5s']]) {
			append(this.autoRefreshSelect, mkOpt(v, t));
		}
		this.diffSelect = append(gExtra, $('select.al2-inp.al2-ca-mini-inp', { title: '双图对比' })) as HTMLSelectElement;
		this.diffSelect.style.maxWidth = '104px';
		append(this.diffSelect, mkOpt('', '对比:无'));
		this.diffTolInput = append(gExtra, $('input.al2-inp.al2-ca-mini-inp', { type: 'number', min: '0', max: '255', value: '8', title: '对比每通道容差' })) as HTMLInputElement;
		this.diffTolInput.style.width = '44px';
		append(gExtra, mkBtn('过滤动态点', '.xs', '禁用在对比两图中发生变化的点')).addEventListener('click', () => this.filterDynamicPoints());

		append(tb, $('.al2-ca-spacer'));
		append(tb, mkBtn('? 帮助', '.xs', '使用说明与快捷键 (? / F3)')).addEventListener('click', () => this.toggleHelpOverlay());
		this.projectBadge = append(tb, $('span.al2-ca-badge')) as HTMLSpanElement;
		this.projectBadge.textContent = '未选择项目';

		// Remote key bar (shown in remote tool or live mirror)
		this.remoteBar = append(stage, $('.al2-ca-remotebar.hidden'));
		append(this.remoteBar, $('span.al2-muted')).textContent = '系统按键:';
		const sysKeys: Array<[string, number]> = [
			['返回', 4],
			['主页', 3],
			['多任务', 187],
			['菜单', 82],
			['音量+', 24],
			['音量-', 25],
			['电源', 26],
		];
		for (const [label, kc] of sysKeys) {
			append(this.remoteBar, mkBtn(label, '.xs', `发送按键 KEYCODE ${kc}`)).addEventListener('click', () => void this.sendRemoteKey(kc, label));
		}

		// Main interactive canvas
		this.canvasWrap = append(stage, $('.al2-ca-canvas-wrap', { tabindex: '0' }));
		this.mainCanvas = append(this.canvasWrap, $('canvas.al2-ca-canvas')) as HTMLCanvasElement;
		this.mainCtx = this.mainCanvas.getContext('2d')!;

		this.emptyHint = append(this.canvasWrap, $('.al2-ca-empty'));
		append(this.emptyHint, $('.al2-ca-empty-title')).textContent = 'AutoLua2 图色助手';
		append(this.emptyHint, $('div')).textContent = '点击左侧「截图」抓取设备画面，或「载入」/ 拖拽图片 / Ctrl+V 粘贴截图';
		append(this.emptyHint, $('.al2-muted')).textContent = '左键点击取点 · 左键拖拽框选手动范围 (m,...) · 右键撤销 · F2 配置 · ? 查看全部快捷键';

		// Cursor-following SGH loupe (241x241 15x15 pixel grid + x/y/HEX/stability footer)
		this.loupe = append(this.canvasWrap, $('.al2-ca-loupe.hidden'));
		this.loupeCanvas = append(this.loupe, $('canvas.al2-ca-loupe-canvas', { width: String(LOUPE_SIZE), height: String(LOUPE_SIZE) })) as HTMLCanvasElement;
		this.loupeCtx = this.loupeCanvas.getContext('2d')!;
		const bar = append(this.loupe, $('.al2-ca-loupe-bar.al2-mono'));
		append(bar, $('span.al2-ca-loupe-k')).textContent = 'x';
		this.loupeXEl = append(bar, $('span.al2-ca-loupe-v')) as HTMLSpanElement;
		append(bar, $('span.al2-ca-loupe-k')).textContent = 'y';
		this.loupeYEl = append(bar, $('span.al2-ca-loupe-v')) as HTMLSpanElement;
		this.loupeSwatch = append(bar, $('span.al2-swatch.al2-ca-loupe-sw')) as HTMLSpanElement;
		this.loupeHexEl = append(bar, $('span.al2-ca-loupe-hex')) as HTMLSpanElement;
		this.loupeStabEl = append(bar, $('span.al2-ca-loupe-stab')) as HTMLSpanElement;

		this.cropBar = append(this.canvasWrap, $('.al2-ca-cropbar.hidden'));
		this.cropInfo = append(this.cropBar, $('span')) as HTMLSpanElement;
		const trLbl = append(this.cropBar, $('label.al2-row', { title: '以裁剪图四角颜色为背景色，容差 ±8 内置为透明（适合不规则图标找图）' }));
		this.cropTransparentCheck = append(trLbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
		append(trLbl, $('span')).textContent = '四角吸色透明';
		append(this.cropBar, mkBtn('保存到项目 res/', '.primary.xs')).addEventListener('click', () => void this.saveCrop(true));
		append(this.cropBar, mkBtn('另存为...', '.xs')).addEventListener('click', () => void this.saveCrop(false));
		append(this.cropBar, mkBtn('取消', '.xs')).addEventListener('click', () => this.clearCrop());

		const status = append(stage, $('.al2-ca-status'));
		this.cursorStatus = append(status, $('span')) as HTMLSpanElement;
		this.cursorStatus.textContent = '坐标: -';
		this.imageStatus = append(status, $('span')) as HTMLSpanElement;
		this.imageStatus.textContent = '图像: -';
		this.captureStatus = append(status, $('span')) as HTMLSpanElement;
		this.captureStatus.textContent = '就绪';

		this.filmstrip = append(stage, $('.al2-ca-filmstrip.hidden'));
	}

	private buildSplitter(ws: HTMLElement): void {
		const splitter = append(ws, $('.al2-ca-splitter', { title: '拖动调整右侧面板宽度' }));
		let dragging = false;
		let startX = 0;
		let startW = 360;
		this._register(addDisposableListener(splitter, 'pointerdown', e => {
			if (e.button !== 0) { return; }
			dragging = true;
			startX = e.clientX;
			startW = this.rightPanel.getBoundingClientRect().width;
			splitter.setPointerCapture(e.pointerId);
			splitter.classList.add('dragging');
		}));
		this._register(addDisposableListener(splitter, 'pointermove', e => {
			if (!dragging) { return; }
			const next = Math.max(260, Math.min(620, Math.round(startW - (e.clientX - startX))));
			this.rightPanel.style.width = `${next}px`;
			this.prefs.rightPanelWidth = next;
		}));
		const end = () => {
			if (!dragging) { return; }
			dragging = false;
			splitter.classList.remove('dragging');
			this.savePrefs();
		};
		this._register(addDisposableListener(splitter, 'pointerup', end));
		this._register(addDisposableListener(splitter, 'pointercancel', end));
	}

	private buildRightPanel(ws: HTMLElement): void {
		this.rightPanel = append(ws, $('.al2-ca-right'));
		const tabs = append(this.rightPanel, $('.al2-ca-tabs'));
		const addTab = (id: 'pick' | 'test' | 'ocr' | 'library', label: string) => {
			const b = append(tabs, $(`button.al2-ca-tab${id === 'pick' ? '.active' : ''}`)) as HTMLButtonElement;
			if (id === 'pick') {
				append(b, $('span')).textContent = `${label}(`;
				this.ptCountTab = append(b, $('span')) as HTMLSpanElement;
				this.ptCountTab.textContent = '0';
				append(b, $('span')).textContent = ')';
			} else if (id === 'library') {
				append(b, $('span')).textContent = `${label}(`;
				this.libCount = append(b, $('span')) as HTMLSpanElement;
				this.libCount.textContent = '0';
				append(b, $('span')).textContent = ')';
			} else {
				b.textContent = label;
			}
			b.addEventListener('click', () => this.switchTab(id));
			this.tabBtns.set(id, b);
			const body = append(this.rightPanel, $(`.al2-ca-tab-body${id === 'pick' ? '.active.al2-ca-tab-pick' : ''}`));
			this.tabBodies.set(id, body);
			return body;
		};

		this.buildPickTab(addTab('pick', '取色'));
		this.buildTestTab(addTab('test', '测试解析'));
		this.buildOcrTab(addTab('ocr', 'OCR 测试'));
		this.buildLibraryTab(addTab('library', '特征库'));
	}

	private buildPickTab(body: HTMLElement): void {
		const head = append(body, $('.al2-sgh-table-head'));
		const r1 = append(head, $('.al2-row'));
		append(r1, $('span.al2-muted')).textContent = '名称';
		this.featNameInput = append(r1, $('input.al2-inp.al2-flex1', { type: 'text', value: 'btn_target', title: '特征名称 (N)' })) as HTMLInputElement;
		this.orderSelect = append(r1, $('select.al2-inp', { title: '查找方向 (FindOrder)' })) as HTMLSelectElement;
		this.orderSelect.style.maxWidth = '136px';
		for (const o of FIND_ORDER_OPTIONS) {
			append(this.orderSelect, mkOpt(String(o.value), o.label));
		}

		const r2 = append(head, $('.al2-row.between'));
		const leftBtns = append(r2, $('.al2-row'));
		append(leftBtns, mkBtn('撤销', '.xs', 'Ctrl+Z')).addEventListener('click', () => this.undoPoints());
		append(leftBtns, mkBtn('重做', '.xs', 'Ctrl+Y')).addEventListener('click', () => this.redoPoints());
		append(leftBtns, mkBtn('计算偏色', '.xs', '合并选中点的同坐标或相邻行并计算偏色')).addEventListener('click', () => this.computeOffsetForSelected());
		const rightBtns = append(r2, $('.al2-row'));
		this.btnToggleOffsetCol = append(rightBtns, mkBtn('偏色列', '.xs', '显示/隐藏表格偏色列'));
		this.btnToggleOffsetCol.addEventListener('click', () => {
			this.prefs.showOffsetColumn = !this.prefs.showOffsetColumn;
			this.btnToggleOffsetCol.classList.toggle('active', this.prefs.showOffsetColumn);
			this.syncColumnVisibility();
			this.savePrefs();
		});
		append(rightBtns, mkBtn('清空', '.xs.danger', '清空取色列表 (Shift+Delete)')).addEventListener('click', () => this.clearPoints());

		// SGH-style DataGrid table
		this.tableWrap = append(body, $('.al2-sgh-table-wrap'));
		const table = append(this.tableWrap, $('table.al2-sgh-table'));
		const thead = append(table, $('thead'));
		const tr = append(thead, $('tr'));
		append(tr, $('th.col-idx')).textContent = '序号';
		this.thAnchor = append(tr, $('th.col-anchor.hidden')) as HTMLTableCellElement;
		this.thAnchor.textContent = '锚点';
		append(tr, $('th.col-coord')).textContent = '坐标';
		append(tr, $('th.col-color')).textContent = '颜色';
		this.thOffset = append(tr, $('th.col-offset.hidden')) as HTMLTableCellElement;
		this.thOffset.textContent = '偏色';
		append(tr, $('th.col-state')).textContent = '状态';
		this.pointsTbody = append(table, $('tbody')) as HTMLTableSectionElement;
		this.pointsEmptyEl = append(this.tableWrap, $('.al2-sgh-table-empty.al2-muted'));
		this.pointsEmptyEl.textContent = '在画布上点击或按 A / Enter / 1-9 取色\n右键表格行可复制坐标/颜色、添加或计算偏色';

		// Compact selected-row inline editor (preserves HEX / cast / negate / alts editing without cluttering table)
		this.ptEditor = append(body, $('.al2-sgh-pt-editor.hidden'));
		const peHead = append(this.ptEditor, $('.al2-row.between'));
		this.ptEditorTitle = append(peHead, $('span.al2-muted.al2-mono')) as HTMLSpanElement;
		const peActs = append(peHead, $('.al2-row'));
		append(peActs, mkBtn('★ 设为首点', '.xs', '移到第 0 行作为找色锚点 (S)')).addEventListener('click', () => this.setSelectedPointAsAnchor());
		append(peActs, mkBtn('删除', '.xs.danger', '删除当前点 (D)')).addEventListener('click', () => this.deleteSelectedPoint());
		const peRow = append(this.ptEditor, $('.al2-row.wrap'));
		append(peRow, $('span.al2-muted')).textContent = '色';
		this.ptEditorHex = append(peRow, $('input.al2-inp.al2-mono', { type: 'text', maxlength: '6', placeholder: 'RRGGBB', title: '6 位十六进制 RGB' })) as HTMLInputElement;
		this.ptEditorHex.style.width = '60px';
		append(peRow, $('span.al2-muted')).textContent = '偏';
		this.ptEditorCast = append(peRow, $('input.al2-inp.al2-mono', { type: 'text', maxlength: '6', placeholder: '默认', title: '留空则沿用全局偏色' })) as HTMLInputElement;
		this.ptEditorCast.style.width = '58px';
		const negLbl = append(peRow, $('label.al2-row', { title: '反色 (!，仅 AutoLua2 格式)' }));
		this.ptEditorNeg = append(negLbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
		negLbl.append('!');
		this.ptEditorAlts = append(peRow, $('input.al2-inp.al2-mono.al2-flex1', { type: 'text', placeholder: '|备选色 (AutoLua2)', title: '备选色，如 |00FF00 或 |00FF00-101010' })) as HTMLInputElement;
		this.ptEditorAlts.style.minWidth = '72px';
	}

	private buildTestTab(body: HTMLElement): void {
		const c1 = append(body, $('.al2-card'));
		append(c1, $('strong')).textContent = '反解析已有图色代码到画布';
		this.parseInput = append(c1, $('textarea.al2-code-box.al2-mono', { rows: '3', placeholder: '粘贴 findFeature / isFeature / findColor / 懒人精灵 / 大漠 / 触动 / EC / Auto.js / 锚点比色 或原始特征串' })) as HTMLTextAreaElement;
		const r1 = append(c1, $('.al2-row'));
		append(r1, mkBtn('解析并定位', '.primary.xs')).addEventListener('click', () => this.runParseSnippet(this.parseInput.value));
		this.parseStatus = append(r1, $('span.al2-muted')) as HTMLSpanElement;

		const c2 = append(body, $('.al2-card'));
		const h2 = append(c2, $('.al2-row.between'));
		append(h2, $('strong')).textContent = '本地匹配测试';
		const b2 = append(h2, $('.al2-row'));
		append(b2, mkBtn('测试当前图', '.xs.primary')).addEventListener('click', () => this.runLocalTest(false));
		append(b2, mkBtn('批量测试历史', '.xs')).addEventListener('click', () => this.runBatchTest());
		const chkLbl = append(c2, $('label.al2-row'));
		this.chkIsFeature255 = append(chkLbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
		append(chkLbl, $('span.al2-muted')).textContent = '兼容旧版引擎 isFeature 255 系数（新版引擎已统一为 765；懒人精灵表按 lr_compat 逐通道折算 sim=1.0）';
		this.matchSummary = append(c2, $('.al2-muted'));
		this.matchSummary.textContent = '点击左侧「测试」或上方按钮查看逐点误差与命中坐标。';
		this.matchHits = append(c2, $('.al2-hits-list'));
		this.matchPoints = append(c2, $('.al2-hits-list'));

		const c3 = append(body, $('.al2-card'));
		append(c3, $('strong')).textContent = '多图批量测试结果';
		this.batchResults = append(c3, $('.al2-hits-list'));
		this.batchResults.textContent = '尚未运行批量测试。';

		const c4 = append(body, $('.al2-card'));
		const h4 = append(c4, $('.al2-row.between'));
		append(h4, $('strong')).textContent = '真机实时测试';
		const b4 = append(h4, $('.al2-row'));
		append(b4, mkBtn('执行真机测试', '.xs')).addEventListener('click', () => void this.runRemoteTest());
		append(b4, mkBtn('远程点击', '.xs')).addEventListener('click', () => void this.runRemoteTap());
		const optsBox = append(c4, $('.al2-ca-remote-opts'));
		const ocrRow = append(optsBox, $('.al2-row'));
		append(ocrRow, $('span.al2-muted')).textContent = 'OCR 补边(px):';
		this.ocrPadInput = append(ocrRow, $('input.al2-inp.al2-ca-mini-inp', { type: 'number', min: '0', max: '128', value: '0', title: '识别前四周留白像素' })) as HTMLInputElement;
		this.ocrPadInput.style.width = '48px';
		append(ocrRow, $('span.al2-muted')).textContent = '底色:';
		this.ocrPadColorInput = append(ocrRow, $('input', { type: 'color', value: '#ffffff', title: 'OCR 补边填充颜色' })) as HTMLInputElement;
		const tplRow = append(optsBox, $('.al2-row'));
		append(tplRow, $('span.al2-muted')).textContent = '找图模板:';
		this.templateNameInput = append(tplRow, $('input.al2-inp.al2-flex1', { type: 'text', placeholder: 'res/ 内文件名，如 btn.png' })) as HTMLInputElement;
		this.templateNameInput.addEventListener('input', () => {
			this.templateImageName = this.templateNameInput.value.trim();
			this.maybeRegenerateCode();
			void this.refreshTemplateThumb();
		});
		append(tplRow, mkBtn('选择', '.xs', '从项目 res/ 选择模板 PNG')).addEventListener('click', () => void this.pickTemplateImage());
		this.templateThumb = append(tplRow, $('img.al2-ca-tpl-thumb.hidden', { alt: 'tpl' })) as HTMLImageElement;
		this.remoteResult = append(c4, $('.al2-muted'));
		this.remoteResult.textContent = '需要已连接设备且脚本处于空闲状态。';
	}

	private buildOcrTab(body: HTMLElement): void {
		const c1 = append(body, $('.al2-card'));
		const h1 = append(c1, $('.al2-row.between'));
		append(h1, $('strong')).textContent = 'MNN PP-OCRv6-tiny 测试';
		this.ocrRoiLabel = append(h1, $('span.al2-ocr-roi.al2-mono')) as HTMLSpanElement;
		this.ocrRoiLabel.textContent = 'ROI: 全屏';

		const modeRow = append(c1, $('.al2-row'));
		append(modeRow, $('span.al2-muted')).textContent = '模式:';
		this.ocrModeSelect = append(modeRow, $('select.al2-inp.al2-flex1', { title: '完整模式先检测文本框再识别；极速单行跳过 DBNet 检测，适合紧贴文字的小区域' })) as HTMLSelectElement;
		append(this.ocrModeSelect, mkOpt('full', '完整检测+识别 (det+rec)'));
		append(this.ocrModeSelect, mkOpt('line', '极速单行 (rec-only · 跳过检测)'));

		const padRow = append(c1, $('.al2-row.wrap'));
		append(padRow, $('span.al2-muted')).textContent = '补边(px):';
		this.ocrTabPadInput = append(padRow, $('input.al2-inp.al2-ca-mini-inp', { type: 'number', min: '0', max: '128', value: '16', title: '小区域建议 16px 防贴边截字；整屏识别可设 0' })) as HTMLInputElement;
		this.ocrTabPadInput.style.width = '48px';
		const smartLbl = append(padRow, $('label.al2-row', { title: '传 -1,-1,-1 自动取裁剪图四角主色补边，适配深色/彩色游戏 UI' }));
		this.ocrTabSmartPadCheck = append(smartLbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
		this.ocrTabSmartPadCheck.checked = true;
		append(smartLbl, $('span.al2-muted')).textContent = '智能四角底色';
		this.ocrTabPadColorInput = append(padRow, $('input', { type: 'color', value: '#ffffff', title: '自定义补边填充色（取消勾选智能底色后生效）' })) as HTMLInputElement;
		this.ocrTabPadColorInput.disabled = true;
		this.ocrTabSmartPadCheck.addEventListener('change', () => {
			this.ocrTabPadColorInput.disabled = this.ocrTabSmartPadCheck.checked;
		});

		const assertRow = append(c1, $('.al2-row'));
		append(assertRow, $('span.al2-muted')).textContent = '关键词:';
		this.ocrAssertInput = append(assertRow, $('input.al2-inp.al2-flex1', { type: 'text', placeholder: '可选断言（支持 | 分隔多关键词，如 师门|完成）' })) as HTMLInputElement;
		this.ocrAssertBadge = append(assertRow, $('span.al2-ocr-assert-badge.hidden')) as HTMLSpanElement;
		this.ocrAssertInput.addEventListener('input', () => {
			this.refreshOcrAssertionUi();
			this.scheduleRender();
		});

		const actRow = append(c1, $('.al2-row.wrap'));
		this.btnOcrCanvas = append(actRow, mkBtn('识别当前画布', '.primary.xs', '裁剪当前画布 ROI 发送至设备执行真实 MNN 推理（支持历史截图与本地导入图）'));
		this.btnOcrCanvas.addEventListener('click', () => void this.runOcrTabTest('canvas'));
		this.btnOcrLive = append(actRow, mkBtn('识别真机实时', '.xs', '直接在已连接设备上实时截屏并执行 OCR'));
		this.btnOcrLive.addEventListener('click', () => void this.runOcrTabTest('live'));
		append(actRow, mkBtn('框选 ROI', '.xs', '切换到框选工具在画布上拖出识别区域 (W)')).addEventListener('click', () => {
			this.setTool('rect');
			this.focusCanvas();
		});
		append(actRow, mkBtn('清空', '.xs', '清空 OCR 识别框与结果')).addEventListener('click', () => this.clearOcrTest());

		const c2 = append(body, $('.al2-card'));
		const h2 = append(c2, $('.al2-row.between'));
		append(h2, $('strong')).textContent = '识别结果';
		const c2Acts = append(h2, $('.al2-row'));
		append(c2Acts, mkBtn('复制全文', '.xs')).addEventListener('click', () => {
			const txt = this.ocrJoinedOutput.value.trim();
			if (!txt) { this.showToast('当前没有可复制的识别文本', 'warn'); return; }
			void this.copyText(txt, '已复制 OCR 识别全文');
		});
		append(c2Acts, mkBtn('生成 Lua 代码', '.xs.primary', '同步左侧格式为当前 OCR 模式并生成可运行 Lua 代码')).addEventListener('click', () => {
			const fmt: CodeFormat = this.ocrModeSelect.value === 'line' ? 'autolua2-ocr-line' : 'autolua2-ocr';
			this.formatSelect.value = fmt;
			this.prefs.format = fmt;
			this.savePrefs();
			this.syncColumnVisibility();
			this.generateCodeNow();
			this.showToast(`已生成 ${fmt === 'autolua2-ocr-line' ? '极速单行 OCR' : '完整 OCR'} Lua 代码`);
		});
		this.ocrStatusEl = append(c2, $('.al2-muted.al2-ocr-meta'));
		this.ocrStatusEl.textContent = '在画布上框选区域后，点击「识别当前画布」或「识别真机实时」（需连接新版 MNN Agent）。';
		this.ocrJoinedOutput = append(c2, $('textarea.al2-code-box.al2-mono', { rows: '3', readonly: 'true', placeholder: '识别合并后的文本将显示在此处...' })) as HTMLTextAreaElement;

		const c3 = append(body, $('.al2-card'));
		append(c3, $('strong')).textContent = '分段明细（悬停联动高亮 · 双击居中）';
		this.ocrBoxList = append(c3, $('.al2-ocr-list'));
		const empty = append(this.ocrBoxList, $('.al2-muted'));
		empty.textContent = '尚未执行 OCR 识别。';
	}

	private buildLibraryTab(body: HTMLElement): void {
		const c = append(body, $('.al2-card'));
		const r = append(c, $('.al2-row'));
		this.libSearch = append(r, $('input.al2-inp.al2-flex1', { type: 'text', placeholder: '搜索特征名称...' })) as HTMLInputElement;
		append(r, mkBtn('导出 Lua', '.xs')).addEventListener('click', () => void this.exportLibraryLua());
		this.libraryList = append(c, $('.al2-lib-list'));
	}

	private buildConfigModal(): void {
		this.configModal = append(this.shell, $('.al2-ca-help.hidden'));
		const card = append(this.configModal, $('.al2-ca-help-card.al2-ca-cfg-card'));
		const head = append(card, $('.al2-row.between'));
		append(head, $('strong')).textContent = '配置 (F2)';
		append(head, mkBtn('关闭 (Esc)', '.xs')).addEventListener('click', () => this.closeConfigModal());

		// SGH Config.xaml basic options
		const sec1 = append(card, $('.al2-ca-help-sec'));
		append(sec1, $('.al2-ca-help-title')).textContent = '基本设置';

		const seg1 = append(sec1, $('.al2-ca-seg-row'));
		append(seg1, $('span')).textContent = '偏色列显示';
		const gOff = append(seg1, $('.al2-ca-seg'));
		const lOffHide = append(gOff, $('label'));
		this.cfgOffsetHide = append(lOffHide, $('input', { type: 'radio', name: 'al2-cfg-off', value: '0' })) as HTMLInputElement;
		append(lOffHide, $('span')).textContent = '隐藏偏色列';
		const lOffShow = append(gOff, $('label'));
		this.cfgOffsetShow = append(lOffShow, $('input', { type: 'radio', name: 'al2-cfg-off', value: '1' })) as HTMLInputElement;
		append(lOffShow, $('span')).textContent = '显示偏色列';

		const seg2 = append(sec1, $('.al2-ca-seg-row'));
		append(seg2, $('span')).textContent = '列表着色方式';
		const gBrush = append(seg2, $('.al2-ca-seg'));
		const lBr0 = append(gBrush, $('label'));
		this.cfgBrushColor = append(lBr0, $('input', { type: 'radio', name: 'al2-cfg-brush', value: '0' })) as HTMLInputElement;
		append(lBr0, $('span')).textContent = '颜色列表着色';
		const lBr1 = append(gBrush, $('label'));
		this.cfgBrushCheck = append(lBr1, $('input', { type: 'radio', name: 'al2-cfg-brush', value: '1' })) as HTMLInputElement;
		append(lBr1, $('span')).textContent = '勾选列表着色';

		const rAllOff = append(sec1, $('.al2-ca-seg-row'));
		append(rAllOff, $('span')).textContent = '全局偏色（留空为 000000）';
		const rAllOffCtrl = append(rAllOff, $('.al2-row'));
		this.cfgAllOffset = append(rAllOffCtrl, $('input.al2-inp.al2-mono', { type: 'text', maxlength: '6', placeholder: '000000' })) as HTMLInputElement;
		this.cfgAllOffset.style.width = '78px';
		append(rAllOffCtrl, mkBtn('强制应用全部', '.xs', '覆盖包括已单独设置偏色的所有行')).addEventListener('click', () => {
			const raw = this.cfgAllOffset.value.trim().toUpperCase();
			if (raw && !isValidHex6(raw)) { this.showToast('偏色须为 6 位十六进制', 'warn'); return; }
			const next = raw || '000000';
			this.pushUndo();
			this.prefs.allOffset = next;
			for (const pt of this.points) { pt.cast = undefined; }
			this.savePrefs();
			this.maskCache = null;
			this.renderPointsList();
			this.maybeRegenerateCode();
			this.scheduleRender();
			this.showToast(`已将全部点偏色统一设为 ${next}`);
		});

		const rPad = append(sec1, $('.al2-ca-seg-row'));
		append(rPad, $('span')).textContent = '自动范围外扩像素 (px)';
		this.cfgAutoPad = append(rPad, $('input.al2-inp.al2-mono', { type: 'number', min: '0', max: '2000', value: '25' })) as HTMLInputElement;
		this.cfgAutoPad.style.width = '78px';

		const lAutoGen = append(sec1, $('label.al2-row'));
		this.cfgAutoGen = append(lAutoGen, $('input', { type: 'checkbox', checked: 'true' })) as HTMLInputElement;
		append(lAutoGen, $('span')).textContent = '取点 / 修改参数时自动更新「生成字符串」（取消则仅在点击「生成」时更新）';

		// SGH DiyFormat section (mirrors diyFormat.json)
		const sec2 = append(card, $('details.al2-ca-help-sec'));
		const sum = append(sec2, $('summary.al2-ca-help-title'));
		sum.style.cursor = 'pointer';
		sum.textContent = '自定义格式 (DiyFormat / 对应 diyFormat.json)';

		const dGrid = append(sec2, $('.al2-ca-diy-grid'));
		const mkDiyField = <T extends HTMLElement>(lbl: string, el: T): T => {
			const wrap = append(dGrid, $('label.al2-ca-diy-field'));
			append(wrap, $('span.al2-muted')).textContent = lbl;
			return append(wrap, el);
		};
		this.cfgDiyMode = mkDiyField('ColorMode (模式)', $('select.al2-inp') as HTMLSelectElement);
		append(this.cfgDiyMode, mkOpt('0', '0 - 字符串找色'));
		append(this.cfgDiyMode, mkOpt('1', '1 - 字符串比色'));
		this.cfgDiyParent = mkDiyField('ParentSplit (点分隔符)', $('input.al2-inp.al2-mono', { type: 'text' }) as HTMLInputElement);
		this.cfgDiyChild = mkDiyField('ChildSplit (项分隔符)', $('input.al2-inp.al2-mono', { type: 'text' }) as HTMLInputElement);
		this.cfgDiyColorPrefix = mkDiyField('ColorPrefix (颜色前缀)', $('input.al2-inp.al2-mono', { type: 'text', placeholder: '如 0x 或 #' }) as HTMLInputElement);
		this.cfgDiyRange = mkDiyField('Range (范围位置)', $('select.al2-inp') as HTMLSelectElement);
		for (const [v, t] of [['-1', '-1 不输出'], ['0', '0 前置'], ['1', '1 后置1'], ['2', '2 后置2']]) {
			append(this.cfgDiyRange, mkOpt(v, t));
		}
		this.cfgDiyPoint = mkDiyField('Point (x,y 位置)', $('select.al2-inp') as HTMLSelectElement);
		for (const [v, t] of [['-1', '-1 不输出'], ['0', '0 前置'], ['1', '1 后置1'], ['2', '2 后置2']]) {
			append(this.cfgDiyPoint, mkOpt(v, t));
		}
		this.cfgDiyPrefix = mkDiyField('Prefix (整体前缀)', $('input.al2-inp.al2-mono', { type: 'text' }) as HTMLInputElement);
		this.cfgDiySuffix = mkDiyField('Suffix (整体后缀)', $('input.al2-inp.al2-mono', { type: 'text' }) as HTMLInputElement);

		const dChks = append(sec2, $('.al2-row.wrap'));
		const lStart = append(dChks, $('label.al2-row'));
		this.cfgDiyStart = append(lStart, $('input', { type: 'checkbox' })) as HTMLInputElement;
		append(lStart, $('span')).textContent = 'StartPoint (找色首点含 0|0)';
		const lBgr = append(dChks, $('label.al2-row'));
		this.cfgDiyBgr = append(lBgr, $('input', { type: 'checkbox' })) as HTMLInputElement;
		append(lBgr, $('span')).textContent = 'BGR (反转 RGB → BBGGRR)';
		append(dChks, $('.al2-ca-spacer'));
		append(dChks, mkBtn('重置默认', '.xs')).addEventListener('click', () => {
			this.fillDiyInputs(DEFAULT_SGH_DIY_FORMAT);
			this.updateDiyPreview();
		});
		this.cfgDiyPreview = append(sec2, $('pre.al2-code-box.al2-mono.al2-ca-diy-preview')) as HTMLPreElement;

		const updatePreview = () => this.updateDiyPreview();
		for (const el of [
			this.cfgAllOffset, this.cfgDiyMode, this.cfgDiyStart, this.cfgDiyBgr, this.cfgDiyParent, this.cfgDiyChild,
			this.cfgDiyColorPrefix, this.cfgDiyRange, this.cfgDiyPoint, this.cfgDiyPrefix, this.cfgDiySuffix,
		]) {
			el.addEventListener('input', updatePreview);
			el.addEventListener('change', updatePreview);
		}

		const foot = append(card, $('.al2-row.between'));
		append(foot, $('span.al2-muted')).textContent = '说明：修改全局偏色会同步更新仍沿用旧全局偏色的行。';
		const fBtns = append(foot, $('.al2-row'));
		append(fBtns, mkBtn('取消', '')).addEventListener('click', () => this.closeConfigModal());
		append(fBtns, mkBtn('确定', '.primary')).addEventListener('click', () => this.commitConfigModal());

		this.configModal.addEventListener('click', e => {
			if (e.target === this.configModal) { this.closeConfigModal(); }
		});
	}

	private fillDiyInputs(cfg: SghDiyFormatConfig): void {
		this.cfgDiyMode.value = String(cfg.colorMode);
		this.cfgDiyStart.checked = cfg.startPoint;
		this.cfgDiyBgr.checked = cfg.bgr;
		this.cfgDiyParent.value = cfg.parentSplit;
		this.cfgDiyChild.value = cfg.childSplit;
		this.cfgDiyColorPrefix.value = cfg.colorPrefix;
		this.cfgDiyRange.value = String(cfg.range);
		this.cfgDiyPoint.value = String(cfg.point);
		this.cfgDiyPrefix.value = cfg.prefix;
		this.cfgDiySuffix.value = cfg.suffix;
	}

	private readDiyInputs(): SghDiyFormatConfig {
		return {
			colorMode: this.cfgDiyMode.value === '1' ? 1 : 0,
			startPoint: this.cfgDiyStart.checked,
			bgr: this.cfgDiyBgr.checked,
			parentSplit: this.cfgDiyParent.value,
			childSplit: this.cfgDiyChild.value,
			colorPrefix: this.cfgDiyColorPrefix.value,
			range: Number.parseInt(this.cfgDiyRange.value, 10) as -1 | 0 | 1 | 2,
			point: Number.parseInt(this.cfgDiyPoint.value, 10) as -1 | 0 | 1 | 2,
			prefix: this.cfgDiyPrefix.value,
			suffix: this.cfgDiySuffix.value,
		};
	}

	private updateDiyPreview(): void {
		const active = this.points.filter(p => p.enabled);
		const pts = active.length > 0 ? active : SAMPLE_DIY_POINTS;
		const out = generateVisionCode({
			name: 'preview',
			rect: active.length > 0 ? this.resolveEffectiveRect() : { x1: 75, y1: 175, x2: 145, y2: 240 },
			points: pts,
			sim: this.getSim(),
			order: this.getOrder(),
			defaultCast: this.cfgAllOffset.value.trim().toUpperCase(),
			format: 'sgh-diy',
			diyFormat: this.readDiyInputs(),
		});
		this.cfgDiyPreview.textContent = `预览：${out.code}`;
	}

	private openConfigModal(): void {
		this.cfgOffsetShow.checked = this.prefs.showOffsetColumn;
		this.cfgOffsetHide.checked = !this.prefs.showOffsetColumn;
		this.cfgBrushCheck.checked = this.prefs.brushMode === 1;
		this.cfgBrushColor.checked = this.prefs.brushMode === 0;
		this.cfgAllOffset.value = this.prefs.allOffset !== '000000' ? this.prefs.allOffset : '';
		this.cfgAutoPad.value = String(this.prefs.autoRangePad);
		this.cfgAutoGen.checked = this.prefs.autoGenerate;
		this.fillDiyInputs(this.prefs.diyFormat);
		const details = this.configModal.querySelector('details');
		if (details && this.getFormat() === 'sgh-diy') { details.open = true; }
		this.updateDiyPreview();
		this.configModal.classList.remove('hidden');
		this.cfgAllOffset.focus();
	}

	private closeConfigModal(): void {
		this.configModal.classList.add('hidden');
		this.focusCanvas();
	}

	private commitConfigModal(): void {
		const rawOff = this.cfgAllOffset.value.trim().toUpperCase();
		if (rawOff && !isValidHex6(rawOff)) {
			this.showToast('全局偏色应为 6 位十六进制（或留空为 000000）', 'warn');
			return;
		}
		const oldOffset = this.prefs.allOffset;
		const nextOffset = rawOff || '000000';
		const pad = Math.max(0, Math.min(2000, Number.parseInt(this.cfgAutoPad.value, 10) || 0));

		this.prefs.showOffsetColumn = this.cfgOffsetShow.checked;
		this.prefs.brushMode = this.cfgBrushCheck.checked ? 1 : 0;
		this.prefs.autoRangePad = pad;
		this.prefs.autoGenerate = this.cfgAutoGen.checked;
		this.prefs.diyFormat = this.readDiyInputs();

		if (nextOffset !== oldOffset) {
			// Mirrors SGH MainWindowViewModel.AllOffsetChanged
			for (const pt of this.points) {
				if (pt.cast !== undefined && pt.cast.toUpperCase() === oldOffset) {
					pt.cast = undefined;
				}
			}
			this.prefs.allOffset = nextOffset;
		}
		this.savePrefs();
		this.btnToggleOffsetCol.classList.toggle('active', this.prefs.showOffsetColumn);
		this.syncColumnVisibility();
		if (!this.rangeManual) { this.syncRangeInput(); }
		this.maskCache = null;
		this.renderPointsList();
		this.maybeRegenerateCode();
		this.scheduleRender();
		this.closeConfigModal();
		this.showToast('配置已保存');
	}

	private buildOffsetModal(): void {
		this.offsetModal = append(this.shell, $('.al2-ca-help.hidden'));
		const card = append(this.offsetModal, $('.al2-ca-help-card.al2-ca-off-card'));
		const head = append(card, $('.al2-row.between'));
		append(head, $('strong')).textContent = '添加偏色';
		append(head, mkBtn('关闭', '.xs')).addEventListener('click', () => this.closeOffsetModal());
		this.offsetModalDesc = append(card, $('.al2-muted.al2-mono')) as HTMLDivElement;
		this.offsetModalInput = append(card, $('input.al2-inp.al2-mono', { type: 'text', maxlength: '6', placeholder: '输入 6 位十六进制，如 101010' })) as HTMLInputElement;
		const presets = append(card, $('.al2-row.wrap'));
		for (const p of OFFSET_PRESETS) {
			append(presets, mkBtn(p === '000000' ? '000000 (无)' : p, '.xs')).addEventListener('click', () => {
				this.offsetModalInput.value = p;
				this.offsetModalInput.focus();
			});
		}
		const foot = append(card, $('.al2-row.between'));
		append(foot, mkBtn('恢复默认', '.xs', '沿用全局偏色')).addEventListener('click', () => {
			this.offsetModalInput.value = '';
			this.commitOffsetModal(true);
		});
		const right = append(foot, $('.al2-row'));
		append(right, mkBtn('取消', '.xs')).addEventListener('click', () => this.closeOffsetModal());
		append(right, mkBtn('确定', '.xs.primary')).addEventListener('click', () => this.commitOffsetModal(false));

		this.offsetModalInput.addEventListener('keydown', e => {
			if (e.code === 'Enter' || e.code === 'NumpadEnter') { e.preventDefault(); this.commitOffsetModal(false); }
			else if (e.code === 'Escape') { e.preventDefault(); this.closeOffsetModal(); }
		});
		this.offsetModal.addEventListener('click', e => {
			if (e.target === this.offsetModal) { this.closeOffsetModal(); }
		});
	}

	private openOffsetModal(pointId: string): void {
		const idx = this.points.findIndex(p => p.id === pointId);
		if (idx < 0) { return; }
		const pt = this.points[idx];
		this.offsetTargetId = pointId;
		this.offsetModalDesc.textContent = `序号 #${idx}  (${pt.x}, ${pt.y})  #${normalizeHex(pt.hex)}  (全局偏色: ${this.prefs.allOffset})`;
		this.offsetModalInput.value = pt.cast ?? (this.prefs.allOffset !== '000000' ? this.prefs.allOffset : '');
		this.offsetModal.classList.remove('hidden');
		this.offsetModalInput.focus();
		this.offsetModalInput.select();
	}

	private closeOffsetModal(): void {
		this.offsetModal.classList.add('hidden');
		this.offsetTargetId = '';
		this.focusCanvas();
	}

	private commitOffsetModal(resetToDefault: boolean): void {
		const pt = this.points.find(p => p.id === this.offsetTargetId);
		if (!pt) { this.closeOffsetModal(); return; }
		if (resetToDefault) {
			this.pushUndo();
			pt.cast = undefined;
		} else {
			const raw = this.offsetModalInput.value.trim().toUpperCase();
			if (!isValidHex6(raw)) {
				this.showToast('偏色字符串长度应为 6 位十六进制', 'warn');
				return;
			}
			this.pushUndo();
			pt.cast = raw;
		}
		this.maskCache = null;
		this.renderPointsList();
		this.maybeRegenerateCode();
		this.scheduleRender();
		this.closeOffsetModal();
	}

	private buildHelpOverlay(): void {
		this.helpOverlay = append(this.shell, $('.al2-ca-help.hidden'));
		const card = append(this.helpOverlay, $('.al2-ca-help-card'));
		const head = append(card, $('.al2-row.between'));
		append(head, $('strong')).textContent = '使用说明与键盘快捷键（支持中文输入法下直接按键）';
		append(head, mkBtn('关闭 (Esc)', '.xs')).addEventListener('click', () => this.toggleHelpOverlay(false));

		const tips = append(card, $('.al2-ca-help-sec'));
		append(tips, $('.al2-ca-help-title')).textContent = '核心操作提示（参考 ScriptGraphicHelper）';
		const tipLines = [
			'• 手动选择查找范围：在取点模式下按住鼠标左键直接拖拽，范围会自动锁定为 m,x1,y1,x2,y2；未加 m, 时按点集外接框自动外扩（默认 ±25px，可在 F2 配置修改）。',
			'• 放大镜纯色指示：中心框绿色（稳）表示 5×5 纯色、橙色（中）表示 3×3 纯色、红色（边）表示边缘/杂色像素，优先选绿框像素更抗抖动。',
			'• 渐进式清空：首次点击「清空」清除输出与范围；再次点击清空取色列表；列表为空时再次点击刷新 ADB 设备列表。',
			'• 计算偏色：在右侧表格右键任意行选择「计算偏色」，会合并同坐标（或相邻）行并计算中心色与偏色值。',
			'• 锚点多点比色：切换为锚点格式后表格会显示 L/C/R 锚点列，按基准分辨率等比缩放后跨分辨率比色测试。',
			'• 快捷键说明：为保留 VS Code 命令面板，未占用 F1；清空表格请使用 Shift+Delete 或右键「清空列表」。',
		];
		for (const line of tipLines) {
			append(tips, $('.al2-muted')).textContent = line;
		}

		const sections: Array<[string, Array<[string, string]>]> = [
			['光标与画布', [
				['↑ ↓ ← →', '移动十字准星 1px（平移模式为 40px）'],
				['Shift + ↑ ↓ ← →', '快速移动 10px（平移模式为 120px）'],
				['按住 Space + ↑ ↓ ← → / 拖拽', '临时平移画布'],
				['+ / = / - / 滚轮', '以光标为中心放大 / 缩小'],
				['0', '适应窗口（支持小键盘）'],
			]],
			['工具与视图', [
				['Q / W / E / H', '切换 取点 / 框选 ROI / 裁图 / 平移'],
				['G / M / P / R', '切换 像素网格 / 色域掩码 / 显示选取点 / 右转 90°'],
				['F6', '截取当前设备画面'],
				['Shift + [ / ]', '切换 上一张 / 下一张 历史截图'],
			]],
			['取点与微调', [
				['A / Enter（取点）', '在当前光标处新增取色点'],
				['1 – 9', '在当前光标处替换/新增第 1–9 个点'],
				['[ / ]', '选中 上一个 / 下一个 点并定位光标'],
				['Alt + ↑ ↓ ← →', '微调选中点 1px 并重采样（+Shift 为 10px）'],
				['X / S', '启用/禁用选中点 / 设为首点锚点 ★'],
				['D / Delete / Backspace', '删除选中点（Shift+Delete 清空全部）'],
				['Ctrl+Z / Ctrl+Y', '撤销 / 重做（也支持 Ctrl+Shift+Z）'],
			]],
			['范围、配置与输出', [
				['F2 / F3 / ?', '打开配置弹窗 / 打开或关闭本帮助'],
				['N', '聚焦特征名称输入框'],
				['F / B / Shift+B', '范围 全屏 / 紧贴点集 / 外扩 +25'],
				['T / Shift+T', '本地匹配测试 / 真机实时测试'],
				['C（或无选区 Ctrl+C）', '复制生成字符串'],
				['Ctrl+Enter / Ctrl+S', '插入到上一个 Lua 编辑器 / 存特征库'],
				['Esc', '关闭弹窗 / 退出输入 / 清除测试命中'],
			]],
		];
		const grid = append(card, $('.al2-ca-help-grid'));
		for (const [title, rows] of sections) {
			const sec = append(grid, $('.al2-ca-help-sec'));
			append(sec, $('.al2-ca-help-title')).textContent = title;
			for (const [key, desc] of rows) {
				const r = append(sec, $('.al2-ca-help-row'));
				append(r, $('kbd.al2-mono')).textContent = key;
				append(r, $('span')).textContent = desc;
			}
		}
		this.helpOverlay.addEventListener('click', e => {
			if (e.target === this.helpOverlay) { this.toggleHelpOverlay(false); }
		});
	}

	private isAnyModalOpen(): boolean {
		return !this.helpOverlay.classList.contains('hidden') ||
			!this.configModal.classList.contains('hidden') ||
			!this.offsetModal.classList.contains('hidden');
	}

	private toggleHelpOverlay(force?: boolean): void {
		const next = force ?? this.helpOverlay.classList.contains('hidden');
		this.helpOverlay.classList.toggle('hidden', !next);
		if (!next) { this.focusCanvas(); }
	}

	private bindEvents(): void {
		this.resizeObserver = new ResizeObserver(() => this.updateCanvasSize());
		this.resizeObserver.observe(this.canvasWrap);

		this._register(addDisposableListener(this.deviceSelect, 'change', () => {
			this.targetDeviceId = this.deviceSelect.value || undefined;
		}));
		this._register(addDisposableListener(this.btnCapture, 'click', () => void this.captureScreenshot()));
		this._register(addDisposableListener(this.autoRefreshSelect, 'change', () => {
			const ms = Number.parseInt(this.autoRefreshSelect.value, 10);
			this.autoRefreshMs = Number.isFinite(ms) && ms >= 500 ? ms : 0;
			this.syncAutoRefreshTimer(true);
		}));
		this._register(addDisposableListener(this.btnGrid, 'click', () => { this.toggleGrid(); this.focusCanvas(); }));
		this._register(addDisposableListener(this.btnMask, 'click', () => { this.toggleMask(); this.focusCanvas(); }));
		this._register(addDisposableListener(this.btnShowPoints, 'click', () => { this.toggleShowPoints(); this.focusCanvas(); }));
		this._register(addDisposableListener(this.diffSelect, 'change', () => {
			this.diffImageId = this.diffSelect.value;
			this.diffCache = null;
			this.scheduleRender();
		}));
		this._register(addDisposableListener(this.diffTolInput, 'input', () => {
			this.diffTol = Math.max(0, Math.min(255, Number.parseInt(this.diffTolInput.value, 10) || 0));
			this.diffCache = null;
			this.scheduleRender();
		}));

		// Similarity preset <-> exact numeric
		this._register(addDisposableListener(this.simPresetSelect, 'change', () => {
			const v = this.simPresetSelect.value;
			if (v !== 'custom') {
				this.setSimValue(Number(v) / 100, true);
			} else {
				this.simInput.focus();
				this.simInput.select();
			}
		}));
		this._register(addDisposableListener(this.simInput, 'input', () => {
			const v = Number.parseFloat(this.simInput.value);
			if (Number.isFinite(v)) {
				const clamped = Math.max(0, Math.min(1, v));
				this.prefs.sim = clamped;
				this.syncSimPreset(clamped);
				this.savePrefs();
				this.maskCache = null;
				this.maybeRegenerateCode();
				this.scheduleRender();
			}
		}));

		// Format change (show anchor column & backfill L/C/R without wiping points)
		this._register(addDisposableListener(this.formatSelect, 'change', () => {
			const fmt = this.getFormat();
			this.prefs.format = fmt;
			this.savePrefs();
			if (isAnchorFormat(fmt)) {
				this.ensureAnchorMetadata();
			}
			this.syncColumnVisibility();
			this.renderPointsList();
			this.maybeRegenerateCode();
			this.scheduleRender();
		}));

		for (const el of [this.devWidthInput, this.devHeightInput]) {
			this._register(addDisposableListener(el, 'change', () => this.maybeRegenerateCode()));
		}

		// Unified Range input
		const commitRange = () => {
			const raw = this.rangeInput.value.trim();
			if (!raw) {
				this.rangeManual = false;
				this.syncRangeInput();
				this.maybeRegenerateCode();
				this.scheduleRender();
				return;
			}
			const parsed = parseRangeText(raw);
			if (!parsed) {
				this.showToast('范围格式应为 x1,y1,x2,y2 或 m,x1,y1,x2,y2', 'warn');
				this.syncRangeInput();
				return;
			}
			this.rangeManual = parsed.manual;
			this.rect = parsed.rect;
			this.rangeInput.value = formatRangeText(parsed.rect, parsed.manual);
			this.updateRangeUiMeta();
			this.maybeRegenerateCode();
			this.scheduleRender();
		};
		this._register(addDisposableListener(this.rangeInput, 'change', commitRange));
		this._register(addDisposableListener(this.rangeInput, 'keydown', e => {
			if (e.code === 'Enter' || e.code === 'NumpadEnter') {
				e.preventDefault();
				commitRange();
				this.focusCanvas();
			}
		}));

		this._register(addDisposableListener(this.featNameInput, 'input', () => this.maybeRegenerateCode()));
		this._register(addDisposableListener(this.orderSelect, 'change', () => this.maybeRegenerateCode()));
		this._register(addDisposableListener(this.libSearch, 'input', () => this.renderFeatureLibrary()));

		// Selected-row inline editor bindings
		this._register(addDisposableListener(this.ptEditorHex, 'input', () => {
			const pt = this.points.find(p => p.id === this.selectedPointId);
			if (!pt) { return; }
			const v = this.ptEditorHex.value.trim().toUpperCase().replace(/[^0-9A-F]/g, '');
			if (v.length === 6) {
				pt.hex = v;
				this.maskCache = null;
				this.renderPointsList(false, true);
				this.maybeRegenerateCode();
				this.scheduleRender();
			}
		}));
		this._register(addDisposableListener(this.ptEditorCast, 'input', () => {
			const pt = this.points.find(p => p.id === this.selectedPointId);
			if (!pt) { return; }
			const v = this.ptEditorCast.value.trim().toUpperCase().replace(/[^0-9A-F]/g, '');
			if (v.length === 0) {
				pt.cast = undefined;
			} else if (v.length === 6) {
				pt.cast = v;
			} else {
				return;
			}
			this.maskCache = null;
			this.renderPointsList(false, true);
			this.maybeRegenerateCode();
			this.scheduleRender();
		}));
		this._register(addDisposableListener(this.ptEditorNeg, 'change', () => {
			const pt = this.points.find(p => p.id === this.selectedPointId);
			if (!pt) { return; }
			pt.negate = this.ptEditorNeg.checked;
			this.maskCache = null;
			this.renderPointsList(false, true);
			this.maybeRegenerateCode();
			this.scheduleRender();
		}));
		this._register(addDisposableListener(this.ptEditorAlts, 'input', () => {
			const pt = this.points.find(p => p.id === this.selectedPointId);
			if (!pt) { return; }
			pt.alts = this.ptEditorAlts.value.trim() || undefined;
			this.maskCache = null;
			this.renderPointsList(false, true);
			this.maybeRegenerateCode();
			this.scheduleRender();
		}));

		// Table background context menu
		this._register(addDisposableListener(this.tableWrap, 'contextmenu', e => {
			if ((e.target as HTMLElement | null)?.closest('tr[data-pt-id]')) { return; }
			e.preventDefault();
			const actions: IAction[] = [];
			if (this.points.length > 0) {
				actions.push(new Action('clear', '清空列表', undefined, true, () => this.clearPoints()));
				actions.push(new Separator());
			}
			actions.push(new Action('cfg', '打开配置 (F2)', undefined, true, () => this.openConfigModal()));
			this.contextMenuService.showContextMenu({
				getAnchor: () => ({ x: e.clientX, y: e.clientY }),
				getActions: () => actions,
			});
		}));

		// Canvas pointer, wheel, drag/drop, paste
		this._register(addDisposableListener(this.canvasWrap, 'contextmenu', e => {
			e.preventDefault();
			if (this.tool === 'pick') { this.undoPoints(); }
		}));
		this._register(addDisposableListener(this.canvasWrap, 'wheel', e => {
			e.preventDefault();
			const b = this.mainCanvas.getBoundingClientRect();
			this.setZoom(this.zoom * (e.deltaY < 0 ? 1.18 : 1 / 1.18), e.clientX - b.left, e.clientY - b.top);
		}, { passive: false }));

		this._register(addDisposableListener(this.mainCanvas, 'pointerdown', e => this.onPointerDown(e)));
		this._register(addDisposableListener(this.mainCanvas, 'pointermove', e => this.onPointerMove(e)));
		this._register(addDisposableListener(this.mainCanvas, 'pointerup', e => this.onPointerUp(e)));
		this._register(addDisposableListener(this.mainCanvas, 'pointercancel', () => {
			this.drag = null;
			this.updateCursor();
			this.updateLoupe();
			this.scheduleRender();
		}));
		this._register(addDisposableListener(this.mainCanvas, 'pointerleave', () => {
			if (!this.drag && !this.cursorFromKeyboard && !this.kbAnchor) {
				this.cursor = null;
				this.updateLoupe();
				this.scheduleRender();
			}
		}));

		this._register(addDisposableListener(this.canvasWrap, 'dragover', e => { e.preventDefault(); this.canvasWrap.classList.add('drag-over'); }));
		this._register(addDisposableListener(this.canvasWrap, 'dragleave', () => this.canvasWrap.classList.remove('drag-over')));
		this._register(addDisposableListener(this.canvasWrap, 'drop', e => {
			e.preventDefault();
			this.canvasWrap.classList.remove('drag-over');
			const files = e.dataTransfer?.files;
			if (files) {
				for (const f of Array.from(files)) { this.readBlob(f); }
			}
		}));
		this._register(addDisposableListener(this.shell, 'paste', e => {
			const items = e.clipboardData?.items;
			if (!items) { return; }
			for (const item of Array.from(items)) {
				if (item.type.startsWith('image/')) {
					const file = item.getAsFile();
					if (file) { e.preventDefault(); this.readBlob(file); return; }
				}
			}
		}));
		this._register(addDisposableListener(this.shell, 'keydown', e => this.onKeyDown(e)));
		this._register(addDisposableListener(this.window.document, 'keydown', e => {
			if (!this.isVisible() || !this.input || !this.group.isActive(this.input)) { return; }
			const active = this.window.document.activeElement as HTMLElement | null;
			if (active && this.shell.contains(active)) { return; }
			if (active && active !== this.window.document.body && active !== this.window.document.documentElement) { return; }
			this.onKeyDown(e);
		}));
		this._register(addDisposableListener(this.window, 'keyup', e => {
			if (e.code === 'Space' && this.spaceHeld) { this.spaceHeld = false; this.updateCursor(); }
		}));
		this._register(addDisposableListener(this.window, 'blur', () => {
			if (this.spaceHeld) { this.spaceHeld = false; this.updateCursor(); }
		}));
	}

	override async setInput(input: ColorAssistantEditorInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		this.syncHostState();
		if (input.pendingRequest) {
			const req = input.pendingRequest;
			input.pendingRequest = undefined;
			this.applyRequest(req);
		}
		this.window.requestAnimationFrame(() => {
			if (this.isVisible() && this.input && this.group.isActive(this.input)) {
				this.focusCanvas();
			}
		});
	}

	override focus(): void {
		super.focus();
		this.focusCanvas();
	}

	private focusCanvas(): void {
		this.canvasWrap?.focus({ preventScroll: true });
	}

	private applyRequest(req: IColorAssistantOpenRequest): void {
		if (req.deviceId) {
			this.targetDeviceId = req.deviceId;
			this.deviceSelect.value = req.deviceId;
		}
		if (req.captureNow) {
			void this.captureScreenshot();
		}
		if (req.parseSnippet) {
			this.switchTab('test');
			this.runParseSnippet(req.parseSnippet);
		} else if (req.initialTab) {
			this.switchTab(req.initialTab);
		}
	}

	override layout(_dimension: Dimension): void {
		this.updateCanvasSize();
	}

	private updateCanvasSize(): void {
		if (!this.canvasWrap) { return; }
		const r = this.canvasWrap.getBoundingClientRect();
		const dpr = this.window.devicePixelRatio || 1;
		this.viewWidth = Math.max(1, Math.floor(r.width));
		this.viewHeight = Math.max(1, Math.floor(r.height));
		this.mainCanvas.width = Math.floor(this.viewWidth * dpr);
		this.mainCanvas.height = Math.floor(this.viewHeight * dpr);
		this.mainCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
		this.scheduleRender();
	}

	private syncHostState(): void {
		const devices = this.service.getDevices();
		const activeId = this.targetDeviceId ?? this.service.getActiveDevice()?.id ?? '';
		clearNode(this.deviceSelect);
		if (devices.length === 0) {
			append(this.deviceSelect, mkOpt('', '无可用设备'));
		} else {
			for (const d of devices) {
				const tag = d.connected ? '●' : d.adbSerial ? 'ADB' : '○';
				append(this.deviceSelect, mkOpt(d.id, `${tag} ${d.name}`));
			}
			this.deviceSelect.value = devices.some(d => d.id === activeId) ? activeId : devices[0].id;
		}
		const proj = this.service.getActiveProject();
		this.projectBadge.textContent = proj ? `${proj.name} v${proj.version}` : '未选择项目';
		if (!this.hasStoredPrefs) {
			const defaults = this.service.getColorAssistantDefaults();
			this.setSimValue(defaults.sim, false);
			this.prefs.allOffset = isValidHex6(defaults.cast) ? defaults.cast.trim().toUpperCase() : '000000';
			this.orderSelect.value = String(defaults.order);
		}
		this.maybeRegenerateCode();
	}

	private showToast(text: string, level: 'info' | 'warn' | 'error' = 'info', durationMs = 2600): void {
		this.toastEl.textContent = text;
		this.toastEl.className = `al2-ca-toast${level === 'error' ? ' error' : level === 'warn' ? ' warn' : ''}`;
		if (this.toastTimer !== null) { this.window.clearTimeout(this.toastTimer); }
		this.toastTimer = this.window.setTimeout(() => {
			this.toastEl.classList.add('hidden');
			this.toastTimer = null;
		}, durationMs);
	}

	private setTestResult(text: string, state: 'neutral' | 'ok' | 'fail'): void {
		this.resultInput.value = text;
		this.resultInput.classList.toggle('ok', state === 'ok');
		this.resultInput.classList.toggle('fail', state === 'fail');
	}

	private syncSimPreset(sim: number): void {
		const pct = Math.round(sim * 100);
		if (Math.abs(sim - pct / 100) < 1e-6 && (SIM_PRESETS as readonly number[]).includes(pct)) {
			this.simPresetSelect.value = String(pct);
		} else {
			this.simPresetSelect.value = 'custom';
		}
	}

	private setSimValue(sim: number, persist: boolean): void {
		const clamped = Math.max(0, Math.min(1, Number.isFinite(sim) ? sim : 0.9));
		this.prefs.sim = clamped;
		this.simInput.value = String(Number(clamped.toFixed(4)));
		this.syncSimPreset(clamped);
		if (persist) {
			this.savePrefs();
			this.maskCache = null;
			this.maybeRegenerateCode();
			this.scheduleRender();
		}
	}

	private syncColumnVisibility(): void {
		const showAnchor = isAnchorFormat(this.getFormat());
		this.thAnchor.classList.toggle('hidden', !showAnchor);
		this.anchorBaseRow.classList.toggle('hidden', !showAnchor);
		this.thOffset.classList.toggle('hidden', !this.prefs.showOffsetColumn);
		if (showAnchor) {
			const img = this.getActiveImage();
			if (!this.devWidthInput.value && img) { this.devWidthInput.value = String(this.points[0]?.devWidth ?? img.width); }
			if (!this.devHeightInput.value && img) { this.devHeightInput.value = String(this.points[0]?.devHeight ?? img.height); }
		}
	}

	private ensureAnchorMetadata(): void {
		const img = this.getActiveImage();
		const w = this.getDevWidth() || img?.width || 0;
		const h = this.getDevHeight() || img?.height || 0;
		if (w > 0 && !this.devWidthInput.value) { this.devWidthInput.value = String(w); }
		if (h > 0 && !this.devHeightInput.value) { this.devHeightInput.value = String(h); }
		for (const pt of this.points) {
			if (!pt.anchor) { pt.anchor = assignAnchorKind(pt.x, pt.devWidth ?? w); }
			if (!pt.devWidth && w > 0) { pt.devWidth = w; }
			if (!pt.devHeight && h > 0) { pt.devHeight = h; }
		}
	}

	private getDevWidth(): number {
		const n = Number.parseInt(this.devWidthInput.value, 10);
		if (Number.isFinite(n) && n > 0) { return n; }
		return this.points[0]?.devWidth ?? this.getActiveImage()?.width ?? 0;
	}

	private getDevHeight(): number {
		const n = Number.parseInt(this.devHeightInput.value, 10);
		if (Number.isFinite(n) && n > 0) { return n; }
		return this.points[0]?.devHeight ?? this.getActiveImage()?.height ?? 0;
	}

	private switchTab(tab: 'pick' | 'test' | 'ocr' | 'library'): void {
		this.activeTab = tab;
		for (const [k, b] of this.tabBtns) { b.classList.toggle('active', k === tab); }
		for (const [k, el] of this.tabBodies) { el.classList.toggle('active', k === tab); }
		if (tab === 'ocr') {
			this.updateOcrRoiLabel();
		}
		this.scheduleRender();
	}

	private clearMatchResult(): void {
		this.lastMatch = null;
		this.lastMatchFromTest = false;
		this.lastMatchFormat = undefined;
		this.remoteOcrBoxes = [];
		this.highlightedOcrIdx = -1;
		this.remoteImageHit = null;
		if (this.hidePointsForMatchResult) {
			this.hidePointsForMatchResult = false;
			this.syncShowPointsButton();
		}
	}

	private isShowingPickedPoints(): boolean {
		return this.showPoints && !this.hidePointsForMatchResult;
	}

	private syncShowPointsButton(): void {
		const visible = this.isShowingPickedPoints();
		this.btnShowPoints.classList.toggle('active', visible);
		this.btnShowPoints.title = visible ? '隐藏已选取点 (P)' : '显示已选取点 (P)';
	}

	private toggleShowPoints(): void {
		if (this.hidePointsForMatchResult && this.showPoints) {
			this.hidePointsForMatchResult = false;
		} else {
			this.showPoints = !this.showPoints;
			this.prefs.showPoints = this.showPoints;
			this.savePrefs();
			if (this.showPoints) {
				this.hidePointsForMatchResult = false;
			}
		}
		this.syncShowPointsButton();
		this.scheduleRender();
	}

	private toggleGrid(): void {
		this.gridForced = !this.gridForced;
		this.btnGrid.classList.toggle('active', this.gridForced);
		this.scheduleRender();
	}

	private toggleMask(): void {
		this.maskEnabled = !this.maskEnabled;
		this.btnMask.classList.toggle('active', this.maskEnabled);
		this.maskCache = null;
		this.scheduleRender();
	}

	private setTool(tool: ToolKind): void {
		this.tool = tool;
		this.kbAnchor = null;
		for (const [k, b] of this.toolBtns) { b.classList.toggle('active', k === tool); }
		this.remoteBar.classList.toggle('hidden', tool !== 'remote' && !this.liveMirrorActive);
		this.updateCursor();
		if (tool !== 'crop' && this.cropRect) { this.clearCrop(); }
		this.updateLoupe();
		this.scheduleRender();
		this.focusCanvas();
	}

	private updateCursor(handle?: HandleKind): void {
		if (this.tool === 'pan' || this.spaceHeld) {
			this.canvasWrap.style.cursor = this.drag?.kind === 'pan' ? 'grabbing' : 'grab';
			return;
		}
		if (handle) {
			const map: Record<HandleKind, string> = { nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', move: 'move' };
			this.canvasWrap.style.cursor = map[handle];
			return;
		}
		if (this.tool === 'remote') {
			this.canvasWrap.style.cursor = 'pointer';
			return;
		}
		this.canvasWrap.style.cursor = 'crosshair';
	}

	private getActiveImage(): LoadedImage | undefined { return this.images.find(i => i.id === this.activeImageId); }
	private getDiffImage(): LoadedImage | undefined { return this.diffImageId && this.diffImageId !== this.activeImageId ? this.images.find(i => i.id === this.diffImageId) : undefined; }
	private getActiveAnchor(): ColorPoint | undefined { return this.points.find(p => p.enabled) ?? this.points[0]; }
	private getSim(): number { const v = Number.parseFloat(this.simInput.value); return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.9; }
	private getDefaultCast(): string { return this.prefs.allOffset === '000000' ? '' : this.prefs.allOffset; }
	private getOrder(): FindOrder { const n = Number.parseInt(this.orderSelect.value, 10); return n >= 0 && n <= 7 ? (n as FindOrder) : FindOrder.LEFT_RIGHT_UP_DOWN; }
	private getFormat(): CodeFormat { return this.formatSelect.value as CodeFormat; }

	private syncAutoRefreshTimer(captureImmediately = false): void {
		this.autoRefreshTimer.cancel();
		if (this.autoRefreshMs >= 500 && this.editorVisible && !this.liveMirrorActive) {
			this.autoRefreshTimer.cancelAndSet(() => void this.captureScreenshot(), this.autoRefreshMs);
			if (captureImmediately) {
				void this.captureScreenshot();
			}
		}
	}

	private releaseImageBuffers(img: LoadedImage): void {
		img.rgba = undefined;
		img.thumbUrl = undefined;
		img.canvas.width = 0;
		img.canvas.height = 0;
	}

	private evictInactiveRgba(): void {
		for (const item of this.images) {
			if (item.id !== this.activeImageId) {
				item.rgba = undefined;
			}
		}
	}

	private estimateImageBytes(img: LoadedImage): number {
		return img.width * img.height * 4;
	}

	private pruneImageHistory(): boolean {
		let evicted = false;
		let totalBytes = 0;
		for (const item of this.images) {
			totalBytes += this.estimateImageBytes(item);
		}
		while (this.images.length > 1 && (this.images.length > MAX_HISTORY || totalBytes > MAX_HISTORY_BYTES)) {
			let evictIdx = this.images.length - 1;
			while (evictIdx > 0 && this.images[evictIdx].id === this.activeImageId) {
				evictIdx--;
			}
			if (this.images[evictIdx].id === this.activeImageId) {
				break;
			}
			const [rem] = this.images.splice(evictIdx, 1);
			totalBytes -= this.estimateImageBytes(rem);
			evicted = true;
			if (this.diffImageId === rem.id) {
				this.diffImageId = '';
				this.diffCache = null;
			}
			this.releaseImageBuffers(rem);
		}
		return evicted;
	}

	private getThumbUrl(img: LoadedImage): string {
		if (img.thumbUrl) {
			return img.thumbUrl;
		}
		const scale = Math.min(1, THUMB_MAX_W / Math.max(1, img.width), THUMB_MAX_H / Math.max(1, img.height));
		const tw = Math.max(1, Math.round(img.width * scale));
		const th = Math.max(1, Math.round(img.height * scale));
		const tc = makeOffscreen(this.window.document, tw, th);
		const tctx = tc.getContext('2d');
		if (tctx) {
			tctx.drawImage(img.canvas, 0, 0, tw, th);
			img.thumbUrl = tc.toDataURL('image/jpeg', 0.72);
		} else {
			img.thumbUrl = '';
		}
		tc.width = 0;
		tc.height = 0;
		return img.thumbUrl;
	}

	/** Lazily extracts RGBA data; caches it only on the currently active image to cap RAM. */
	private getImageRgba(img: LoadedImage): RgbaImage {
		if (img.rgba) {
			return img.rgba;
		}
		const ctx = img.canvas.getContext('2d', { willReadFrequently: true })!;
		const rgba: RgbaImage = {
			width: img.width,
			height: img.height,
			data: ctx.getImageData(0, 0, img.width, img.height).data,
		};
		if (img.id === this.activeImageId) {
			img.rgba = rgba;
		}
		return rgba;
	}

	private readPixel(img: LoadedImage, x: number, y: number): [number, number, number] {
		const cx = Math.max(0, Math.min(img.width - 1, x));
		const cy = Math.max(0, Math.min(img.height - 1, y));
		if (img.rgba) {
			const idx = (cy * img.width + cx) * 4;
			return [img.rgba.data[idx], img.rgba.data[idx + 1], img.rgba.data[idx + 2]];
		}
		// Avoid full-frame getImageData during live mirror or when probing an inactive diff image.
		if (this.liveMirrorActive || img.id !== this.activeImageId) {
			const ctx = img.canvas.getContext('2d', { willReadFrequently: true });
			if (ctx) {
				const d = ctx.getImageData(cx, cy, 1, 1).data;
				return [d[0], d[1], d[2]];
			}
		}
		const rgba = this.getImageRgba(img);
		const idx = (cy * img.width + cx) * 4;
		return [rgba.data[idx], rgba.data[idx + 1], rgba.data[idx + 2]];
	}

	private screenToImage(clientX: number, clientY: number) {
		const b = this.mainCanvas.getBoundingClientRect();
		return {
			x: Math.floor((clientX - b.left - this.panX) / this.zoom),
			y: Math.floor((clientY - b.top - this.panY) / this.zoom),
		};
	}

	private imageToScreen(ix: number, iy: number) {
		return { x: this.panX + ix * this.zoom, y: this.panY + iy * this.zoom };
	}

	private setZoom(next: number, pivotSx?: number, pivotSy?: number): void {
		const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next));
		const sx = pivotSx ?? this.viewWidth / 2;
		const sy = pivotSy ?? this.viewHeight / 2;
		const ix = (sx - this.panX) / this.zoom;
		const iy = (sy - this.panY) / this.zoom;
		this.zoom = clamped;
		this.panX = sx - ix * clamped;
		this.panY = sy - iy * clamped;
		this.zoomLabel.textContent = `${Math.round(clamped * 100)}%`;
		this.updateLoupe();
		this.scheduleRender();
	}

	private setZoomAroundCursor(factor: number): void {
		if (this.cursor) {
			const sp = this.imageToScreen(this.cursor.x + 0.5, this.cursor.y + 0.5);
			this.setZoom(this.zoom * factor, sp.x, sp.y);
		} else {
			this.setZoom(this.zoom * factor);
		}
	}

	private ensureCursor(): { x: number; y: number } | null {
		const img = this.getActiveImage();
		if (!img) { return null; }
		if (this.cursor && this.cursor.x >= 0 && this.cursor.y >= 0 && this.cursor.x < img.width && this.cursor.y < img.height) {
			return this.cursor;
		}
		const cx = Math.max(0, Math.min(img.width - 1, Math.floor((this.viewWidth / 2 - this.panX) / this.zoom)));
		const cy = Math.max(0, Math.min(img.height - 1, Math.floor((this.viewHeight / 2 - this.panY) / this.zoom)));
		this.cursor = { x: cx, y: cy };
		this.cursorFromKeyboard = true;
		return this.cursor;
	}

	private ensureCursorVisible(): void {
		const cur = this.cursor;
		if (!cur) { return; }
		const margin = Math.min(56, Math.floor(Math.min(this.viewWidth, this.viewHeight) / 4));
		const sp = this.imageToScreen(cur.x + 0.5, cur.y + 0.5);
		if (sp.x < margin) { this.panX += margin - sp.x; }
		else if (sp.x > this.viewWidth - margin) { this.panX -= sp.x - (this.viewWidth - margin); }
		if (sp.y < margin) { this.panY += margin - sp.y; }
		else if (sp.y > this.viewHeight - margin) { this.panY -= sp.y - (this.viewHeight - margin); }
	}

	private centerOnPoint(x: number, y: number): void {
		this.panX = this.viewWidth / 2 - (x + 0.5) * this.zoom;
		this.panY = this.viewHeight / 2 - (y + 0.5) * this.zoom;
		this.cursor = { x, y };
		this.cursorFromKeyboard = true;
		this.updateLoupe();
		this.scheduleRender();
	}

	private fitImageToView(): void {
		const img = this.getActiveImage();
		if (!img) { return; }
		const z = Math.max(MIN_ZOOM, Math.min(4, Math.min((this.viewWidth - 36) / img.width, (this.viewHeight - 36) / img.height)));
		this.zoom = z;
		this.panX = (this.viewWidth - img.width * z) / 2;
		this.panY = (this.viewHeight - img.height * z) / 2;
		this.zoomLabel.textContent = `${Math.round(z * 100)}%`;
		this.scheduleRender();
	}

	private resolveEffectiveRect(): Rect {
		const img = this.getActiveImage();
		if (this.rangeManual) {
			return normalizeRect(this.rect);
		}
		const auto = computeAutoRange(this.points, img?.width ?? 0, img?.height ?? 0, this.prefs.autoRangePad);
		if (auto) { return auto; }
		return img ? { x1: 0, y1: 0, x2: img.width - 1, y2: img.height - 1 } : normalizeRect(this.rect);
	}

	private updateRangeUiMeta(): void {
		const r = normalizeRect(this.rect);
		const w = Math.max(0, r.x2 - r.x1 + 1);
		const h = Math.max(0, r.y2 - r.y1 + 1);
		this.rangeInput.title = this.rangeManual
			? `手动锁定范围: ${w} × ${h} px（去掉 m, 恢复自动）`
			: `自动范围 (±${this.prefs.autoRangePad}px): ${w} × ${h} px`;
		this.btnRangeAuto.classList.toggle('active', !this.rangeManual);
		this.updateOcrRoiLabel();
	}

	private syncRangeInput(preserveEmpty = false): void {
		const img = this.getActiveImage();
		if (this.rangeManual) {
			this.rect = normalizeRect(this.rect);
			this.rangeInput.value = formatRangeText(this.rect, true);
		} else {
			const auto = computeAutoRange(this.points, img?.width ?? 0, img?.height ?? 0, this.prefs.autoRangePad);
			if (auto) {
				this.rect = auto;
				if (!preserveEmpty || this.rangeInput.value.trim() !== '') {
					this.rangeInput.value = formatRangeText(auto, false);
				}
			} else {
				this.rect = img ? { x1: 0, y1: 0, x2: img.width - 1, y2: img.height - 1 } : { x1: 0, y1: 0, x2: 0, y2: 0 };
				this.rangeInput.value = '';
			}
		}
		this.updateRangeUiMeta();
	}

	private setRect(next: Rect, clampToImg = true, manual = true): void {
		const img = this.getActiveImage();
		this.rect = clampToImg && img ? clampRect(next, img.width, img.height) : normalizeRect(next);
		this.rangeManual = manual;
		this.rangeInput.value = formatRangeText(this.rect, manual);
		this.updateRangeUiMeta();
		this.maybeRegenerateCode();
		this.scheduleRender();
	}

	private setFullScreenRect(): void {
		const img = this.getActiveImage();
		if (!img) { return; }
		this.setRect({ x1: 0, y1: 0, x2: img.width - 1, y2: img.height - 1 }, true, true);
	}

	private tightRoi(pad: number): void {
		const active = this.points.filter(p => p.enabled);
		if (active.length === 0) { this.showToast('请先至少选取 1 个点', 'warn'); return; }
		const img = this.getActiveImage();
		const r = computeAutoRange(active, img?.width ?? 0, img?.height ?? 0, pad)!;
		this.setRect(r, Boolean(img), true);
	}

	private onPointsMutated(scrollSelected = false): void {
		this.clearMatchResult();
		this.maskCache = null;
		this.syncRangeInput(!this.prefs.autoGenerate);
		this.renderPointsList(scrollSelected);
		this.maybeRegenerateCode();
		this.scheduleRender();
	}

	private pushUndo(): void {
		this.undoStack.push(this.points.map(p => ({ ...p })));
		if (this.undoStack.length > 50) { this.undoStack.shift(); }
		this.redoStack = [];
	}

	private undoPoints(): void {
		const prev = this.undoStack.pop();
		if (!prev) { this.showToast('没有可撤销的取点记录', 'warn'); return; }
		this.redoStack.push(this.points.map(p => ({ ...p })));
		if (this.redoStack.length > 50) { this.redoStack.shift(); }
		this.points = prev;
		this.onPointsMutated();
	}

	private redoPoints(): void {
		const next = this.redoStack.pop();
		if (!next) { this.showToast('没有可重做的取点记录', 'warn'); return; }
		this.undoStack.push(this.points.map(p => ({ ...p })));
		if (this.undoStack.length > 50) { this.undoStack.shift(); }
		this.points = next;
		this.onPointsMutated();
	}

	private getSelectedPointIndex(): number {
		if (this.points.length === 0) { return -1; }
		const idx = this.points.findIndex(p => p.id === this.selectedPointId);
		return idx >= 0 ? idx : this.points.length - 1;
	}

	private cycleSelectedPoint(delta: number): void {
		if (this.points.length === 0) { return; }
		const curIdx = this.points.findIndex(p => p.id === this.selectedPointId);
		const nextIdx = curIdx < 0
			? (delta > 0 ? 0 : this.points.length - 1)
			: (curIdx + delta + this.points.length) % this.points.length;
		const pt = this.points[nextIdx];
		this.selectedPointId = pt.id;
		this.cursor = { x: pt.x, y: pt.y };
		this.cursorFromKeyboard = true;
		this.maskCache = null;
		this.ensureCursorVisible();
		this.updateLoupe();
		this.renderPointsList(true);
		this.scheduleRender();
	}

	private deleteSelectedPoint(pointId?: string): void {
		const idx = pointId ? this.points.findIndex(p => p.id === pointId) : this.getSelectedPointIndex();
		if (idx < 0) { return; }
		this.pushUndo();
		this.points.splice(idx, 1);
		this.selectedPointId = this.points[Math.min(idx, this.points.length - 1)]?.id ?? '';
		this.onPointsMutated();
	}

	private toggleSelectedPointEnabled(pointId?: string): void {
		const idx = pointId ? this.points.findIndex(p => p.id === pointId) : this.getSelectedPointIndex();
		if (idx < 0) { return; }
		this.pushUndo();
		const pt = this.points[idx];
		pt.enabled = !pt.enabled;
		this.selectedPointId = pt.id;
		this.onPointsMutated();
	}

	private setSelectedPointAsAnchor(pointId?: string): void {
		const idx = pointId ? this.points.findIndex(p => p.id === pointId) : this.getSelectedPointIndex();
		if (idx <= 0) { return; }
		this.pushUndo();
		const [moved] = this.points.splice(idx, 1);
		moved.enabled = true;
		this.points.unshift(moved);
		this.selectedPointId = moved.id;
		this.onPointsMutated(true);
		this.showToast('已设为首点锚点 ★');
	}

	private computeOffsetForSelected(pointId?: string): void {
		const idx = pointId ? this.points.findIndex(p => p.id === pointId) : this.getSelectedPointIndex();
		if (this.points.length < 2 || idx < 0) {
			this.showToast('计算偏色至少需要 2 个取色点', 'warn');
			return;
		}
		const merged = computeMergedOffset(this.points, idx);
		if (!merged) { return; }
		this.pushUndo();
		this.points = merged.points;
		this.selectedPointId = this.points[merged.keptIndex]?.id ?? '';
		if (!this.prefs.showOffsetColumn) {
			this.prefs.showOffsetColumn = true;
			this.btnToggleOffsetCol.classList.add('active');
			this.syncColumnVisibility();
			this.savePrefs();
		}
		this.onPointsMutated(true);
		this.showToast(`已合并 ${merged.mergedCount} 行 → #${merged.hex} 偏色 ${merged.cast}`);
	}

	private nudgeSelectedPoint(dx: number, dy: number, recordUndo: boolean): void {
		const img = this.getActiveImage();
		const idx = this.getSelectedPointIndex();
		if (!img || idx < 0) { return; }
		const pt = this.points[idx];
		const nx = Math.max(0, Math.min(img.width - 1, pt.x + dx));
		const ny = Math.max(0, Math.min(img.height - 1, pt.y + dy));
		if (nx === pt.x && ny === pt.y) { return; }
		if (recordUndo) { this.pushUndo(); }
		const [r, g, b] = this.readPixel(img, nx, ny);
		pt.x = nx;
		pt.y = ny;
		pt.hex = rgbToHex(r, g, b);
		pt.anchor = assignAnchorKind(nx, img.width);
		pt.devWidth = img.width;
		pt.devHeight = img.height;
		this.selectedPointId = pt.id;
		this.cursor = { x: nx, y: ny };
		this.cursorFromKeyboard = true;
		this.ensureCursorVisible();
		this.updateLoupe();
		this.onPointsMutated(true);
	}

	private cycleImage(delta: number): void {
		if (this.images.length <= 1) { return; }
		const idx = this.images.findIndex(i => i.id === this.activeImageId);
		const nextIdx = ((idx < 0 ? 0 : idx) + delta + this.images.length) % this.images.length;
		this.selectImage(this.images[nextIdx].id, false);
	}

	private clearPoints(): void {
		if (this.points.length === 0) { return; }
		this.pushUndo();
		this.points = [];
		this.selectedPointId = '';
		this.onPointsMutated();
	}

	private async progressiveClear(): Promise<void> {
		const hasOutput = this.codeOutput.value.trim() !== '' ||
			this.rangeInput.value.trim() !== '' ||
			this.resultInput.value.trim() !== '' ||
			this.lastMatch !== null;
		if (hasOutput) {
			this.codeOutput.value = '';
			clearNode(this.warningsBox);
			this.warningsBox.classList.add('hidden');
			this.rangeManual = false;
			this.rangeInput.value = '';
			const img = this.getActiveImage();
			this.rect = img ? { x1: 0, y1: 0, x2: img.width - 1, y2: img.height - 1 } : { x1: 0, y1: 0, x2: 0, y2: 0 };
			this.updateRangeUiMeta();
			this.setTestResult('', 'neutral');
			this.clearMatchResult();
			this.scheduleRender();
			this.showToast(this.points.length > 0 ? '已清空输出与范围；再次点击清空取色列表' : '已清空输出与范围');
			return;
		}
		if (this.points.length > 0) {
			this.clearPoints();
			this.showToast('已清空取色列表（Ctrl+Z 可撤销）；再次点击刷新设备');
			return;
		}
		try {
			const count = await this.service.refreshAdb();
			this.showToast(`已刷新设备列表（检测到 ${count} 台 ADB 设备）`);
		} catch (err) {
			this.showToast(`刷新设备失败: ${err instanceof Error ? err.message : String(err)}`, 'error');
		}
	}

	private addOrReplacePoint(x: number, y: number, slotIndex?: number): void {
		const img = this.getActiveImage();
		if (!img || x < 0 || y < 0 || x >= img.width || y >= img.height) { return; }
		const [r, g, b] = this.readPixel(img, x, y);
		const hex = rgbToHex(r, g, b);
		const anchor = assignAnchorKind(x, img.width);
		this.pushUndo();
		const id = `pt_${this.nextPointSeq++}`;
		if (slotIndex !== undefined && slotIndex >= 0 && slotIndex < this.points.length) {
			this.points[slotIndex] = { ...this.points[slotIndex], x, y, hex, enabled: true, anchor, devWidth: img.width, devHeight: img.height };
			this.selectedPointId = this.points[slotIndex].id;
		} else {
			this.points.push({ id, x, y, hex, enabled: true, anchor, devWidth: img.width, devHeight: img.height });
			this.selectedPointId = id;
		}
		if (isAnchorFormat(this.getFormat()) && !this.devWidthInput.value) {
			this.devWidthInput.value = String(img.width);
			this.devHeightInput.value = String(img.height);
		}
		this.onPointsMutated(true);
	}

	private scheduleRender(): void {
		if (this.rafId) { return; }
		this.rafId = this.window.requestAnimationFrame(() => {
			this.rafId = 0;
			this.renderCanvas();
		});
	}

	private getRoiBox() {
		const r = normalizeRect(this.rect);
		const tl = this.imageToScreen(r.x1, r.y1);
		const br = this.imageToScreen(r.x2 + 1, r.y2 + 1);
		return { left: tl.x, top: tl.y, right: br.x, bottom: br.y, width: br.x - tl.x, height: br.y - tl.y };
	}

	private getRoiHandles(): Array<{ kind: HandleKind; x: number; y: number }> {
		const b = this.getRoiBox();
		const mx = (b.left + b.right) / 2;
		const my = (b.top + b.bottom) / 2;
		return [
			{ kind: 'nw', x: b.left, y: b.top }, { kind: 'n', x: mx, y: b.top }, { kind: 'ne', x: b.right, y: b.top },
			{ kind: 'e', x: b.right, y: my }, { kind: 'se', x: b.right, y: b.bottom }, { kind: 's', x: mx, y: b.bottom },
			{ kind: 'sw', x: b.left, y: b.bottom }, { kind: 'w', x: b.left, y: my },
		];
	}

	private hasVisibleRoi(): boolean {
		return this.rangeManual || this.points.some(p => p.enabled) || this.tool === 'rect';
	}

	private hitTestHandle(sx: number, sy: number): HandleKind | undefined {
		if (!this.hasVisibleRoi()) { return undefined; }
		for (const h of this.getRoiHandles()) {
			if (Math.abs(sx - h.x) <= 7 && Math.abs(sy - h.y) <= 7) { return h.kind; }
		}
		const b = this.getRoiBox();
		if (this.tool === 'rect' && sx >= b.left && sx <= b.right && sy >= b.top && sy <= b.bottom) {
			if (Math.abs(sx - b.left) <= 8 || Math.abs(sx - b.right) <= 8 || Math.abs(sy - b.top) <= 8 || Math.abs(sy - b.bottom) <= 8) {
				return 'move';
			}
		}
		return undefined;
	}

	private renderCanvas(): void {
		const w = this.viewWidth;
		const h = this.viewHeight;
		const ctx = this.mainCtx;
		ctx.clearRect(0, 0, w, h);
		const img = this.getActiveImage();
		this.emptyHint.classList.toggle('hidden', Boolean(img));
		if (!img) { return; }

		ctx.save();
		ctx.imageSmoothingEnabled = this.zoom < 2;
		ctx.drawImage(img.canvas, this.panX, this.panY, img.width * this.zoom, img.height * this.zoom);

		const diffImg = this.getDiffImage();
		if (diffImg) {
			const key = `${img.id}|${diffImg.id}|${this.diffTol}`;
			if (this.diffCache?.key !== key) {
				try {
					const { overlay } = diffImages(this.getImageRgba(img), this.getImageRgba(diffImg), this.diffTol);
					this.diffCache = { key, canvas: makeOffscreen(this.window.document, img.width, img.height, overlay) };
				} catch (err) {
					this.showToast((err as Error).message, 'warn');
					this.diffImageId = '';
					this.diffSelect.value = '';
					this.diffCache = null;
				}
			}
			if (this.diffCache) {
				ctx.drawImage(this.diffCache.canvas, this.panX, this.panY, img.width * this.zoom, img.height * this.zoom);
			}
		}

		if (this.maskEnabled) {
			const sel = this.points.find(p => p.id === this.selectedPointId) ?? this.getActiveAnchor();
			if (sel) {
				const rawDesc = formatPointColor(sel, this.getDefaultCast());
				const sim = this.getSim();
				const fmt = this.getFormat();
				const useLr = fmt === 'lazyman-table';
				const desc = useLr ? (sanitizeLazyManColorDesc(rawDesc, simToLazyManChannelTol(sim)) ?? rawDesc) : rawDesc;
				const maskSim = useLr ? 1.0 : sim;
				const key = `${img.id}|${desc}|${maskSim}`;
				if (this.maskCache?.key !== key) {
					try {
						const overlay = buildColorMaskOverlay(this.getImageRgba(img), desc, maskSim);
						this.maskCache = { key, canvas: makeOffscreen(this.window.document, img.width, img.height, overlay) };
					} catch {
						this.maskCache = null;
					}
				}
				if (this.maskCache) {
					ctx.drawImage(this.maskCache.canvas, this.panX, this.panY, img.width * this.zoom, img.height * this.zoom);
				}
			}
		}
		ctx.restore();

		if ((this.gridForced && this.zoom >= 3) || this.zoom >= 6) {
			const sx0 = Math.max(0, Math.floor(-this.panX / this.zoom));
			const sx1 = Math.min(img.width, Math.ceil((w - this.panX) / this.zoom));
			const sy0 = Math.max(0, Math.floor(-this.panY / this.zoom));
			const sy1 = Math.min(img.height, Math.ceil((h - this.panY) / this.zoom));
			ctx.save();
			ctx.strokeStyle = 'rgba(255,255,255,0.16)';
			ctx.beginPath();
			for (let x = sx0; x <= sx1; x++) {
				const px = Math.round(this.panX + x * this.zoom) + 0.5;
				ctx.moveTo(px, Math.max(0, this.panY + sy0 * this.zoom));
				ctx.lineTo(px, Math.min(h, this.panY + sy1 * this.zoom));
			}
			for (let y = sy0; y <= sy1; y++) {
				const py = Math.round(this.panY + y * this.zoom) + 0.5;
				ctx.moveTo(Math.max(0, this.panX + sx0 * this.zoom), py);
				ctx.lineTo(Math.min(w, this.panX + sx1 * this.zoom), py);
			}
			ctx.stroke();
			ctx.restore();
		}

		// ROI overlay
		if (this.hasVisibleRoi()) {
			const b = this.getRoiBox();
			ctx.save();
			ctx.strokeStyle = this.rangeManual ? '#38bdf8' : 'rgba(56,189,248,0.58)';
			ctx.lineWidth = this.rangeManual ? 1.5 : 1.1;
			ctx.setLineDash([6, 4]);
			ctx.strokeRect(b.left + 0.5, b.top + 0.5, b.width, b.height);
			ctx.setLineDash([]);
			ctx.fillStyle = this.rangeManual ? 'rgba(56,189,248,0.08)' : 'rgba(56,189,248,0.03)';
			ctx.fillRect(b.left, b.top, b.width, b.height);
			if (this.rangeManual || this.tool === 'rect') {
				for (const hd of this.getRoiHandles()) {
					ctx.fillStyle = '#0f172a';
					ctx.strokeStyle = '#38bdf8';
					ctx.fillRect(hd.x - 3.5, hd.y - 3.5, 7, 7);
					ctx.strokeRect(hd.x - 3.5, hd.y - 3.5, 7, 7);
				}
			}
			ctx.restore();
		}

		// SGH-style live red dashed SelectRectangle while dragging in pick mode
		if (this.drag?.kind === 'pick-or-rect' && this.drag.draggingRect) {
			const sr = normalizeRect({
				x1: this.drag.startImgX,
				y1: this.drag.startImgY,
				x2: this.drag.curImgX ?? this.drag.startImgX,
				y2: this.drag.curImgY ?? this.drag.startImgY,
			});
			const tl = this.imageToScreen(sr.x1, sr.y1);
			const br = this.imageToScreen(sr.x2 + 1, sr.y2 + 1);
			ctx.save();
			ctx.strokeStyle = '#ff3b30';
			ctx.lineWidth = 1.6;
			ctx.setLineDash([5, 4]);
			ctx.strokeRect(tl.x + 0.5, tl.y + 0.5, br.x - tl.x, br.y - tl.y);
			ctx.setLineDash([]);
			ctx.fillStyle = 'rgba(255,59,48,0.08)';
			ctx.fillRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
			ctx.restore();
		}

		if (this.cropRect) {
			const cr = normalizeRect(this.cropRect);
			const tl = this.imageToScreen(cr.x1, cr.y1);
			const br = this.imageToScreen(cr.x2 + 1, cr.y2 + 1);
			ctx.save();
			ctx.strokeStyle = '#f59e0b';
			ctx.lineWidth = 2;
			ctx.strokeRect(tl.x + 0.5, tl.y + 0.5, br.x - tl.x, br.y - tl.y);
			ctx.fillStyle = 'rgba(245,158,11,0.14)';
			ctx.fillRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
			ctx.restore();
		}

		// Match hits overlay (shown during test results; picked points are hidden by hidePointsForMatchResult)
		if (this.lastMatch?.found && this.lastMatch.allHits && this.lastMatch.allHits.length > 0) {
			const activePts = this.points.filter(p => p.enabled);
			const anchor = activePts[0];
			const matchFmt = this.lastMatchFormat ?? this.getFormat();
			const isSinglePoint = matchFmt === 'autolua2-findColor' || matchFmt === 'autolua2-isColor';
			const isCompare = isCompareFormat(matchFmt, this.prefs.diyFormat);
			const multiHit = this.lastMatch.allHits.length > 1;
			ctx.save();
			this.lastMatch.allHits.forEach((hit, idx) => {
				const isSel = idx === this.selectedHitIndex;
				const sp = this.imageToScreen(hit.x + 0.5, hit.y + 0.5);
				const radius = isSel ? 11 : 7;
				ctx.strokeStyle = 'rgba(0,0,0,0.75)';
				ctx.lineWidth = isSel ? 4.2 : 3;
				ctx.beginPath();
				ctx.arc(sp.x, sp.y, radius, 0, Math.PI * 2);
				ctx.stroke();
				ctx.strokeStyle = isSel ? '#22c55e' : 'rgba(34,197,94,0.75)';
				ctx.lineWidth = isSel ? 2.4 : 1.6;
				ctx.beginPath();
				ctx.arc(sp.x, sp.y, radius, 0, Math.PI * 2);
				ctx.stroke();
				if (isSel) {
					if (isCompare && this.lastMatch!.points.length > 0) {
						for (const dp of this.lastMatch!.points) {
							if (dp.outOfBounds) { continue; }
							const mp = this.imageToScreen(dp.x + 0.5, dp.y + 0.5);
							ctx.fillStyle = '#000';
							ctx.beginPath();
							ctx.arc(mp.x, mp.y, 4, 0, Math.PI * 2);
							ctx.fill();
							ctx.fillStyle = '#22c55e';
							ctx.beginPath();
							ctx.arc(mp.x, mp.y, 2.8, 0, Math.PI * 2);
							ctx.fill();
						}
					} else if (isSinglePoint || !anchor) {
						ctx.fillStyle = '#22c55e';
						ctx.beginPath();
						ctx.arc(sp.x, sp.y, 3, 0, Math.PI * 2);
						ctx.fill();
					} else {
						for (const pt of activePts) {
							const mp = this.imageToScreen(hit.x + (pt.x - anchor.x) + 0.5, hit.y + (pt.y - anchor.y) + 0.5);
							ctx.fillStyle = '#000';
							ctx.beginPath();
							ctx.arc(mp.x, mp.y, 4, 0, Math.PI * 2);
							ctx.fill();
							ctx.fillStyle = '#22c55e';
							ctx.beginPath();
							ctx.arc(mp.x, mp.y, 2.8, 0, Math.PI * 2);
							ctx.fill();
						}
					}
					if (this.lastMatchFromTest) {
						drawTeardropPin(ctx, sp.x, sp.y);
					}
				}
				if (multiHit) {
					const bx = sp.x + radius + 5;
					const by = sp.y - radius - 2;
					ctx.fillStyle = isSel ? '#22c55e' : 'rgba(34,197,94,0.85)';
					ctx.beginPath();
					ctx.arc(bx, by, 7.5, 0, Math.PI * 2);
					ctx.fill();
					ctx.fillStyle = '#000';
					ctx.font = 'bold 9.5px Consolas, monospace';
					ctx.textAlign = 'center';
					ctx.textBaseline = 'middle';
					ctx.fillText(String(idx + 1), bx, by + 0.5);
				}
			});
			ctx.restore();
		}

		// Remote OCR bounding boxes overlay
		if (this.remoteOcrBoxes.length > 0) {
			ctx.save();
			ctx.font = '11px "Microsoft YaHei", sans-serif';
			ctx.textBaseline = 'bottom';
			this.remoteOcrBoxes.forEach((box, idx) => {
				const tl = this.imageToScreen(box.x, box.y);
				const br = this.imageToScreen(box.x + box.w, box.y + box.h);
				const isHl = idx === this.highlightedOcrIdx;
				const isHit = this.matchesOcrAssertion(box.label);
				ctx.strokeStyle = isHl ? '#f59e0b' : isHit ? '#10b981' : '#06b6d4';
				ctx.lineWidth = isHl ? 2.6 : isHit ? 2.2 : 1.8;
				ctx.strokeRect(tl.x, tl.y, Math.max(2, br.x - tl.x), Math.max(2, br.y - tl.y));
				ctx.fillStyle = isHl ? 'rgba(245,158,11,0.22)' : isHit ? 'rgba(16,185,129,0.18)' : 'rgba(6,182,212,0.12)';
				ctx.fillRect(tl.x, tl.y, Math.max(2, br.x - tl.x), Math.max(2, br.y - tl.y));
				if (box.label) {
					const tagText = `#${idx + 1} ${box.label}`;
					const tw = ctx.measureText(tagText).width;
					const ly = Math.max(15, tl.y - 2);
					ctx.fillStyle = isHl ? 'rgba(120,53,15,0.92)' : isHit ? 'rgba(6,78,59,0.90)' : 'rgba(8,51,68,0.88)';
					ctx.fillRect(tl.x, ly - 14, tw + 8, 15);
					ctx.fillStyle = isHl ? '#fde68a' : isHit ? '#6ee7b7' : '#67e8f9';
					ctx.fillText(tagText, tl.x + 4, ly - 1);
				}
			});
			ctx.restore();
		}

		// Remote findImage hit overlay
		if (this.remoteImageHit) {
			const h = this.remoteImageHit;
			const tl = this.imageToScreen(h.x, h.y);
			const br = this.imageToScreen(h.x + h.w, h.y + h.h);
			ctx.save();
			ctx.strokeStyle = '#10b981';
			ctx.lineWidth = 2.4;
			ctx.strokeRect(tl.x, tl.y, Math.max(6, br.x - tl.x), Math.max(6, br.y - tl.y));
			ctx.fillStyle = 'rgba(16,185,129,0.16)';
			ctx.fillRect(tl.x, tl.y, Math.max(6, br.x - tl.x), Math.max(6, br.y - tl.y));
			ctx.restore();
		}

		// Remote swipe drag preview
		if (this.drag?.kind === 'remote' && this.drag.curImgX !== undefined && this.drag.curImgY !== undefined) {
			const sp = this.imageToScreen(this.drag.startImgX + 0.5, this.drag.startImgY + 0.5);
			const ep = this.imageToScreen(this.drag.curImgX + 0.5, this.drag.curImgY + 0.5);
			ctx.save();
			ctx.strokeStyle = '#38bdf8';
			ctx.lineWidth = 2.2;
			ctx.setLineDash([5, 4]);
			ctx.beginPath();
			ctx.moveTo(sp.x, sp.y);
			ctx.lineTo(ep.x, ep.y);
			ctx.stroke();
			ctx.setLineDash([]);
			ctx.fillStyle = '#38bdf8';
			ctx.beginPath();
			ctx.arc(sp.x, sp.y, 4, 0, Math.PI * 2);
			ctx.arc(ep.x, ep.y, 5, 0, Math.PI * 2);
			ctx.fill();
			ctx.restore();
		}

		if (this.isShowingPickedPoints()) {
			const anchorId = this.points.find(p => p.enabled)?.id;
			const showAnchorTag = isAnchorFormat(this.getFormat());
			this.points.forEach((pt, idx) => {
				const sp = this.imageToScreen(pt.x + 0.5, pt.y + 0.5);
				const isAnchor = pt.id === anchorId && !showAnchorTag;
				const isSelected = pt.id === this.selectedPointId;
				const color = isAnchor ? '#e5b546' : PIN_COLORS[(idx % (PIN_COLORS.length - 1)) + 1];
				ctx.save();
				if (!pt.enabled) { ctx.globalAlpha = 0.35; }
				if (isSelected) {
					ctx.strokeStyle = '#ffffff';
					ctx.lineWidth = 1.6;
					ctx.setLineDash([3, 2]);
					ctx.beginPath();
					ctx.arc(sp.x, sp.y, 9.5, 0, Math.PI * 2);
					ctx.stroke();
					ctx.setLineDash([]);
				}
				ctx.strokeStyle = '#000';
				ctx.lineWidth = 3;
				ctx.beginPath();
				ctx.arc(sp.x, sp.y, 5, 0, Math.PI * 2);
				ctx.stroke();
				ctx.strokeStyle = color;
				ctx.lineWidth = 1.8;
				ctx.beginPath();
				ctx.arc(sp.x, sp.y, 5, 0, Math.PI * 2);
				ctx.stroke();
				const bx = sp.x + 12;
				const by = sp.y - 12;
				ctx.fillStyle = color;
				ctx.beginPath();
				ctx.arc(bx, by, 8, 0, Math.PI * 2);
				ctx.fill();
				ctx.fillStyle = '#000';
				ctx.font = 'bold 9.5px Consolas, monospace';
				ctx.textAlign = 'center';
				ctx.textBaseline = 'middle';
				ctx.fillText(showAnchorTag ? (pt.anchor ?? 'L') : isAnchor ? '★' : String(idx), bx, by + 0.5);
				ctx.restore();
			});
		}

		// Active cursor crosshair
		const cur = this.cursor;
		const isActivelyDragging = Boolean(this.drag && (this.drag.kind !== 'pick-or-rect' || this.drag.draggingRect));
		if (cur && !isActivelyDragging && cur.x >= 0 && cur.y >= 0 && cur.x < img.width && cur.y < img.height) {
			const sp = this.imageToScreen(cur.x + 0.5, cur.y + 0.5);
			const px = Math.round(sp.x) + 0.5;
			const py = Math.round(sp.y) + 0.5;
			ctx.save();
			if (this.cursorFromKeyboard || this.kbAnchor) {
				ctx.strokeStyle = 'rgba(0,0,0,0.45)';
				ctx.lineWidth = 2;
				ctx.beginPath();
				ctx.moveTo(0, py); ctx.lineTo(w, py);
				ctx.moveTo(px, 0); ctx.lineTo(px, h);
				ctx.stroke();
				ctx.strokeStyle = this.kbAnchor ? 'rgba(245,158,11,0.9)' : 'rgba(255,59,48,0.85)';
				ctx.lineWidth = 1;
				ctx.setLineDash([4, 4]);
				ctx.beginPath();
				ctx.moveTo(0, py); ctx.lineTo(w, py);
				ctx.moveTo(px, 0); ctx.lineTo(px, h);
				ctx.stroke();
				ctx.setLineDash([]);
			} else {
				const arm = 10;
				ctx.strokeStyle = 'rgba(0,0,0,0.75)';
				ctx.lineWidth = 2.5;
				ctx.beginPath();
				ctx.moveTo(px - arm, py); ctx.lineTo(px + arm, py);
				ctx.moveTo(px, py - arm); ctx.lineTo(px, py + arm);
				ctx.stroke();
				ctx.strokeStyle = '#ff3b30';
				ctx.lineWidth = 1;
				ctx.beginPath();
				ctx.moveTo(px - arm, py); ctx.lineTo(px + arm, py);
				ctx.moveTo(px, py - arm); ctx.lineTo(px, py + arm);
				ctx.stroke();
			}
			if (this.zoom >= 3) {
				const cellTl = this.imageToScreen(cur.x, cur.y);
				ctx.strokeStyle = '#000';
				ctx.lineWidth = 2.5;
				ctx.strokeRect(cellTl.x + 0.5, cellTl.y + 0.5, this.zoom - 1, this.zoom - 1);
				ctx.strokeStyle = '#ff3b30';
				ctx.lineWidth = 1.2;
				ctx.strokeRect(cellTl.x + 0.5, cellTl.y + 0.5, this.zoom - 1, this.zoom - 1);
			}
			ctx.restore();
		}
	}

	private updateLoupe(): void {
		const img = this.getActiveImage();
		const cur = this.cursor;
		const isActivelyDragging = Boolean(this.drag && (this.drag.kind !== 'pick-or-rect' || this.drag.draggingRect));
		if (!img || !cur || this.tool === 'remote' || isActivelyDragging || cur.x < 0 || cur.y < 0 || cur.x >= img.width || cur.y >= img.height) {
			this.loupe.classList.add('hidden');
			if (!img || !cur) { this.cursorStatus.textContent = '坐标: -'; }
			return;
		}
		const bounds = this.canvasWrap.getBoundingClientRect();
		this.loupe.classList.toggle('compact', bounds.width < 580 || bounds.height < 420);
		this.loupe.classList.remove('hidden');

		// Follow cursor & flip cleanly away from right/bottom edges (mirrors SGH Panel_4)
		const screenPt = this.cursorFromKeyboard || !this.lastClientPos
			? this.imageToScreen(cur.x + 0.5, cur.y + 0.5)
			: { x: this.lastClientPos.x - bounds.left, y: this.lastClientPos.y - bounds.top };
		const lw = this.loupe.offsetWidth || (LOUPE_SIZE + 2);
		const lh = this.loupe.offsetHeight || (LOUPE_SIZE + 30);
		let lx = screenPt.x + 20;
		let ly = screenPt.y + 20;
		if (lx + lw + 6 > bounds.width) { lx = screenPt.x - lw - 20; }
		if (ly + lh + 6 > bounds.height) { ly = screenPt.y - lh - 20; }
		lx = Math.max(4, Math.min(Math.max(4, bounds.width - lw - 4), lx));
		ly = Math.max(4, Math.min(Math.max(4, bounds.height - lh - 4), ly));
		this.loupe.style.left = `${Math.round(lx)}px`;
		this.loupe.style.top = `${Math.round(ly)}px`;

		// Render SGH 241x241 15x15 grid with rgb(75,75,75) 1px borders.
		// During live mirror (without cached full RGBA), read only the local 15x15 patch instead of full-frame getImageData.
		let patchRgba: RgbaImage;
		let patchOffX = 0;
		let patchOffY = 0;
		if (img.rgba || !this.liveMirrorActive) {
			patchRgba = this.getImageRgba(img);
		} else {
			patchOffX = Math.max(0, cur.x - LOUPE_HALF);
			patchOffY = Math.max(0, cur.y - LOUPE_HALF);
			const x1 = Math.min(img.width, cur.x + LOUPE_HALF + 1);
			const y1 = Math.min(img.height, cur.y + LOUPE_HALF + 1);
			const pw = Math.max(1, x1 - patchOffX);
			const ph = Math.max(1, y1 - patchOffY);
			const pctx = img.canvas.getContext('2d', { willReadFrequently: true })!;
			patchRgba = { width: pw, height: ph, data: pctx.getImageData(patchOffX, patchOffY, pw, ph).data };
		}
		const lctx = this.loupeCtx;
		lctx.fillStyle = 'rgb(75,75,75)';
		lctx.fillRect(0, 0, LOUPE_SIZE, LOUPE_SIZE);
		for (let dy = -LOUPE_HALF; dy <= LOUPE_HALF; dy++) {
			const py = cur.y + dy;
			const ry = (dy + LOUPE_HALF) * LOUPE_STRIDE + 1;
			for (let dx = -LOUPE_HALF; dx <= LOUPE_HALF; dx++) {
				const px = cur.x + dx;
				if (px >= 0 && py >= 0 && px < img.width && py < img.height) {
					const idx = ((py - patchOffY) * patchRgba.width + (px - patchOffX)) * 4;
					lctx.fillStyle = `rgb(${patchRgba.data[idx]},${patchRgba.data[idx + 1]},${patchRgba.data[idx + 2]})`;
				} else {
					lctx.fillStyle = '#000000';
				}
				lctx.fillRect((dx + LOUPE_HALF) * LOUPE_STRIDE + 1, ry, LOUPE_STRIDE - 1, LOUPE_STRIDE - 1);
			}
		}

		// SGH LoupeWriteBitmap.IsOffsetSame center stability highlight ring
		const stab = computePixelStability(patchRgba, cur.x - patchOffX, cur.y - patchOffY, 10);
		const stabStyle = STABILITY_STYLE[stab];
		const c0 = LOUPE_HALF * LOUPE_STRIDE;
		lctx.strokeStyle = 'rgba(0,0,0,0.65)';
		lctx.lineWidth = 4.5;
		lctx.strokeRect(c0 + 0.5, c0 + 0.5, LOUPE_STRIDE, LOUPE_STRIDE);
		lctx.strokeStyle = stabStyle.color;
		lctx.lineWidth = 2.6;
		lctx.strokeRect(c0 + 0.5, c0 + 0.5, LOUPE_STRIDE, LOUPE_STRIDE);

		const cIdx = ((cur.y - patchOffY) * patchRgba.width + (cur.x - patchOffX)) * 4;
		const r = patchRgba.data[cIdx];
		const g = patchRgba.data[cIdx + 1];
		const b = patchRgba.data[cIdx + 2];
		const hex = rgbToHex(r, g, b);
		const hsv = rgbToHsv(r, g, b);
		this.loupeXEl.textContent = String(cur.x);
		this.loupeYEl.textContent = String(cur.y);
		this.loupeSwatch.style.background = `#${hex}`;
		this.loupeHexEl.textContent = `#${hex}`;
		this.loupeStabEl.textContent = stabStyle.label;
		this.loupeStabEl.style.background = stabStyle.color;

		const anchor = this.getActiveAnchor();
		const delta = anchor ? ` Δ(${cur.x - anchor.x},${cur.y - anchor.y})` : '';
		const kbHint = this.kbAnchor
			? `  [${this.kbAnchor.kind === 'rect' ? '框选 ROI' : '裁图'}中：移光标后按 Enter 确认，Esc 取消]`
			: '';
		this.cursorStatus.textContent = `坐标: (${cur.x},${cur.y})${delta}  #${hex}  RGB(${r},${g},${b})  HSV(${hsv.h}° ${hsv.s}% ${hsv.v}%)  [${stabStyle.label}]${kbHint}`;
	}

	private onPointerDown(e: PointerEvent): void {
		this.focusCanvas();
		this.kbAnchor = null;
		this.cursorFromKeyboard = false;
		const img = this.getActiveImage();
		if (!img) { return; }
		const b = this.mainCanvas.getBoundingClientRect();
		const pos = this.screenToImage(e.clientX, e.clientY);
		if (e.button === 1 || (e.button === 0 && (this.tool === 'pan' || this.spaceHeld))) {
			this.drag = { kind: 'pan', startClientX: e.clientX, startClientY: e.clientY, startPanX: this.panX, startPanY: this.panY, startImgX: pos.x, startImgY: pos.y };
			this.mainCanvas.setPointerCapture(e.pointerId);
			this.updateCursor();
			this.updateLoupe();
			return;
		}
		if (e.button !== 0) { return; }
		if (this.tool === 'rect' || this.tool === 'pick') {
			const handle = this.hitTestHandle(e.clientX - b.left, e.clientY - b.top);
			if (handle) {
				this.drag = { kind: 'rect-edit', startClientX: e.clientX, startClientY: e.clientY, startPanX: this.panX, startPanY: this.panY, startImgX: pos.x, startImgY: pos.y, origRect: normalizeRect(this.rect), handle };
				this.mainCanvas.setPointerCapture(e.pointerId);
				this.updateCursor(handle);
				this.updateLoupe();
				return;
			}
		}
		const cx = Math.max(0, Math.min(img.width - 1, pos.x));
		const cy = Math.max(0, Math.min(img.height - 1, pos.y));
		if (this.tool === 'pick') {
			if (pos.x >= 0 && pos.y >= 0 && pos.x < img.width && pos.y < img.height) {
				this.drag = {
					kind: 'pick-or-rect',
					startClientX: e.clientX,
					startClientY: e.clientY,
					startPanX: this.panX,
					startPanY: this.panY,
					startImgX: pos.x,
					startImgY: pos.y,
					curImgX: pos.x,
					curImgY: pos.y,
					draggingRect: false,
				};
				this.mainCanvas.setPointerCapture(e.pointerId);
			}
		} else if (this.tool === 'rect') {
			this.drag = { kind: 'rect-new', startClientX: e.clientX, startClientY: e.clientY, startPanX: this.panX, startPanY: this.panY, startImgX: cx, startImgY: cy };
			this.setRect({ x1: cx, y1: cy, x2: cx, y2: cy }, true, true);
			this.mainCanvas.setPointerCapture(e.pointerId);
			this.updateLoupe();
		} else if (this.tool === 'crop') {
			this.drag = { kind: 'crop', startClientX: e.clientX, startClientY: e.clientY, startPanX: this.panX, startPanY: this.panY, startImgX: cx, startImgY: cy };
			this.cropRect = { x1: cx, y1: cy, x2: cx, y2: cy };
			this.updateCropBar();
			this.updateLoupe();
			this.scheduleRender();
			this.mainCanvas.setPointerCapture(e.pointerId);
		} else if (this.tool === 'remote') {
			this.drag = {
				kind: 'remote',
				startClientX: e.clientX,
				startClientY: e.clientY,
				startPanX: this.panX,
				startPanY: this.panY,
				startImgX: cx,
				startImgY: cy,
				startTimeMs: Date.now(),
				curImgX: cx,
				curImgY: cy,
			};
			this.mainCanvas.setPointerCapture(e.pointerId);
			this.scheduleRender();
		}
	}

	private onPointerMove(e: PointerEvent): void {
		this.lastClientPos = { x: e.clientX, y: e.clientY };
		this.cursorFromKeyboard = false;
		const img = this.getActiveImage();
		const pos = this.screenToImage(e.clientX, e.clientY);
		this.cursor = pos;
		if (this.drag && img) {
			const d = this.drag;
			if (d.kind === 'pan') {
				this.panX = d.startPanX + (e.clientX - d.startClientX);
				this.panY = d.startPanY + (e.clientY - d.startClientY);
				this.scheduleRender();
				return;
			}
			const cx = Math.max(0, Math.min(img.width - 1, pos.x));
			const cy = Math.max(0, Math.min(img.height - 1, pos.y));
			if (d.kind === 'pick-or-rect') {
				d.curImgX = cx;
				d.curImgY = cy;
				if (!d.draggingRect && Math.hypot(e.clientX - d.startClientX, e.clientY - d.startClientY) >= 8) {
					d.draggingRect = true;
					this.loupe.classList.add('hidden');
				}
				if (!d.draggingRect) { this.updateLoupe(); }
				this.scheduleRender();
				return;
			}
			if (d.kind === 'rect-new') { this.setRect({ x1: d.startImgX, y1: d.startImgY, x2: cx, y2: cy }, true, true); return; }
			if (d.kind === 'crop') { this.cropRect = clampRect({ x1: d.startImgX, y1: d.startImgY, x2: cx, y2: cy }, img.width, img.height); this.updateCropBar(); this.scheduleRender(); return; }
			if (d.kind === 'remote') { d.curImgX = cx; d.curImgY = cy; this.scheduleRender(); return; }
			if (d.kind === 'rect-edit' && d.origRect && d.handle) {
				const r = { ...d.origRect };
				if (d.handle === 'move') {
					const rw = r.x2 - r.x1;
					const rh = r.y2 - r.y1;
					const nx1 = Math.max(0, Math.min(img.width - 1 - rw, r.x1 + pos.x - d.startImgX));
					const ny1 = Math.max(0, Math.min(img.height - 1 - rh, r.y1 + pos.y - d.startImgY));
					this.setRect({ x1: nx1, y1: ny1, x2: nx1 + rw, y2: ny1 + rh }, true, true);
				} else {
					if (d.handle.includes('w')) { r.x1 = cx; }
					if (d.handle.includes('e')) { r.x2 = cx; }
					if (d.handle.includes('n')) { r.y1 = cy; }
					if (d.handle.includes('s')) { r.y2 = cy; }
					this.setRect(r, true, true);
				}
				return;
			}
		} else if (img && (this.tool === 'rect' || this.tool === 'pick')) {
			const b = this.mainCanvas.getBoundingClientRect();
			this.updateCursor(this.hitTestHandle(e.clientX - b.left, e.clientY - b.top));
		}
		this.updateLoupe();
		this.scheduleRender();
	}

	private onPointerUp(_e: PointerEvent): void {
		const d = this.drag;
		const img = this.getActiveImage();
		this.drag = null;
		if (d?.kind === 'pick-or-rect' && img) {
			if (d.draggingRect) {
				const sr = clampRect({
					x1: d.startImgX,
					y1: d.startImgY,
					x2: d.curImgX ?? d.startImgX,
					y2: d.curImgY ?? d.startImgY,
				}, img.width, img.height);
				if (sr.x2 - sr.x1 >= 4 || sr.y2 - sr.y1 >= 4) {
					this.setRect(sr, true, true);
					this.showToast(`已锁定手动范围: ${formatRangeText(sr, true)}`);
				} else {
					this.addOrReplacePoint(d.startImgX, d.startImgY);
				}
			} else {
				this.addOrReplacePoint(d.startImgX, d.startImgY);
			}
		} else if (d?.kind === 'remote' && img) {
			const ex = d.curImgX ?? d.startImgX;
			const ey = d.curImgY ?? d.startImgY;
			const dist = Math.hypot(ex - d.startImgX, ey - d.startImgY);
			const dur = Math.max(80, Math.min(1500, Date.now() - (d.startTimeMs ?? Date.now())));
			void this.dispatchRemoteGesture(d.startImgX, d.startImgY, ex, ey, dist < 8, dur);
		}
		this.updateCursor();
		this.updateLoupe();
		this.scheduleRender();
	}

	private onKeyDown(e: KeyboardEvent): void {
		const code = e.code;
		const mod = e.ctrlKey || e.metaKey;
		const target = e.target as HTMLElement | null;
		const isInput = Boolean(target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable));
		const consume = () => { e.preventDefault(); e.stopPropagation(); };

		if (code === 'Escape' || e.key === 'Escape') {
			if (!this.offsetModal.classList.contains('hidden')) { consume(); this.closeOffsetModal(); return; }
			if (!this.configModal.classList.contains('hidden')) { consume(); this.closeConfigModal(); return; }
			if (!this.helpOverlay.classList.contains('hidden')) { consume(); this.toggleHelpOverlay(false); return; }
			if (isInput) { consume(); target?.blur(); this.focusCanvas(); return; }
			if (this.kbAnchor) { consume(); this.kbAnchor = null; this.updateLoupe(); this.scheduleRender(); return; }
			if (this.cropRect) { consume(); this.clearCrop(); return; }
			if (this.lastMatch) { consume(); this.clearMatchResult(); this.scheduleRender(); return; }
			return;
		}

		if (this.isAnyModalOpen()) {
			if (!this.helpOverlay.classList.contains('hidden') && ((code === 'Slash' && e.shiftKey) || e.key === '?' || e.key === '？' || code === 'F3')) {
				consume();
				this.toggleHelpOverlay(false);
			}
			return;
		}

		if (code === 'F6') { consume(); void this.captureScreenshot(); return; }
		if (mod && code === 'KeyS') { consume(); void this.saveCurrentFeature(); return; }
		if (mod && code === 'Enter') { consume(); void this.insertCode(this.codeOutput.value); return; }

		if (isInput) { return; }

		if ((code === 'Slash' && e.shiftKey) || e.key === '?' || e.key === '？' || code === 'F3') {
			if (!mod && !e.altKey) { consume(); this.toggleHelpOverlay(); return; }
		}

		if (mod) {
			if (!e.altKey && code === 'KeyZ' && !e.shiftKey) { consume(); this.undoPoints(); return; }
			if (!e.altKey && (code === 'KeyY' || (code === 'KeyZ' && e.shiftKey))) { consume(); this.redoPoints(); return; }
			if (!e.altKey && code === 'KeyC') {
				const sel = this.window.getSelection()?.toString() ?? '';
				if (!sel) { consume(); void this.copyCode(this.codeOutput.value); }
				return;
			}
			return;
		}

		const onButton = target?.tagName === 'BUTTON';
		if (code === 'Space' && !e.altKey) {
			if (onButton) { return; }
			consume();
			if (!this.spaceHeld) { this.spaceHeld = true; this.updateCursor(); }
			return;
		}

		const isArrow = code === 'ArrowUp' || code === 'ArrowDown' || code === 'ArrowLeft' || code === 'ArrowRight';
		if (isArrow) {
			const img = this.getActiveImage();
			if (!img) { return; }
			const dirX = code === 'ArrowRight' ? 1 : code === 'ArrowLeft' ? -1 : 0;
			const dirY = code === 'ArrowDown' ? 1 : code === 'ArrowUp' ? -1 : 0;
			if (this.spaceHeld || (this.tool === 'pan' && !e.altKey)) {
				consume();
				const panStep = e.shiftKey ? 120 : 40;
				this.panX -= dirX * panStep;
				this.panY -= dirY * panStep;
				this.scheduleRender();
				return;
			}
			const step = e.shiftKey ? 10 : 1;
			if (e.altKey) {
				if (this.tool === 'rect') {
					consume();
					const r = normalizeRect(this.rect);
					const rw = r.x2 - r.x1;
					const rh = r.y2 - r.y1;
					const nx1 = Math.max(0, Math.min(img.width - 1 - rw, r.x1 + dirX * step));
					const ny1 = Math.max(0, Math.min(img.height - 1 - rh, r.y1 + dirY * step));
					this.setRect({ x1: nx1, y1: ny1, x2: nx1 + rw, y2: ny1 + rh }, true, true);
				} else if (this.points.length > 0) {
					consume();
					this.nudgeSelectedPoint(dirX * step, dirY * step, !e.repeat);
				}
				return;
			}
			consume();
			const cur = this.ensureCursor()!;
			const nx = Math.max(0, Math.min(img.width - 1, cur.x + dirX * step));
			const ny = Math.max(0, Math.min(img.height - 1, cur.y + dirY * step));
			this.cursor = { x: nx, y: ny };
			this.cursorFromKeyboard = true;
			if (this.kbAnchor) {
				if (this.kbAnchor.kind === 'rect') {
					this.setRect({ x1: this.kbAnchor.x, y1: this.kbAnchor.y, x2: nx, y2: ny }, true, true);
				} else {
					this.cropRect = clampRect({ x1: this.kbAnchor.x, y1: this.kbAnchor.y, x2: nx, y2: ny }, img.width, img.height);
					this.updateCropBar();
				}
			}
			this.ensureCursorVisible();
			this.updateLoupe();
			this.scheduleRender();
			return;
		}

		if (e.altKey) { return; }

		if (code === 'F2') {
			consume();
			this.openConfigModal();
			return;
		}

		if (code === 'Enter' || code === 'NumpadEnter') {
			if (onButton) { return; }
			const img = this.getActiveImage();
			if (!img) { return; }
			consume();
			const cur = this.ensureCursor()!;
			if (this.tool === 'pick') {
				this.addOrReplacePoint(cur.x, cur.y);
			} else if (this.tool === 'rect') {
				if (!this.kbAnchor) {
					this.kbAnchor = { kind: 'rect', x: cur.x, y: cur.y };
					this.setRect({ x1: cur.x, y1: cur.y, x2: cur.x, y2: cur.y }, true, true);
					this.showToast('已定 ROI 起点，方向键移动后按 Enter 确认');
				} else {
					this.setRect({ x1: this.kbAnchor.x, y1: this.kbAnchor.y, x2: cur.x, y2: cur.y }, true, true);
					this.kbAnchor = null;
					this.showToast('ROI 已锁定');
				}
				this.updateLoupe();
				this.scheduleRender();
			} else if (this.tool === 'crop') {
				if (!this.kbAnchor && this.cropRect) {
					void this.saveCrop(true);
				} else if (!this.kbAnchor) {
					this.kbAnchor = { kind: 'crop', x: cur.x, y: cur.y };
					this.cropRect = { x1: cur.x, y1: cur.y, x2: cur.x, y2: cur.y };
					this.updateCropBar();
					this.showToast('已定裁图起点，方向键移动后按 Enter 确认');
				} else {
					this.cropRect = clampRect({ x1: this.kbAnchor.x, y1: this.kbAnchor.y, x2: cur.x, y2: cur.y }, img.width, img.height);
					this.kbAnchor = null;
					this.updateCropBar();
					this.showToast('裁图选区已确认，再按 Enter 保存到 res/');
				}
				this.updateLoupe();
				this.scheduleRender();
			}
			return;
		}

		if (code === 'BracketLeft') { consume(); if (e.shiftKey) { this.cycleImage(-1); } else { this.cycleSelectedPoint(-1); } return; }
		if (code === 'BracketRight') { consume(); if (e.shiftKey) { this.cycleImage(1); } else { this.cycleSelectedPoint(1); } return; }
		if (code === 'Delete' || code === 'Backspace') {
			consume();
			if (e.shiftKey && code === 'Delete') { this.clearPoints(); } else { this.deleteSelectedPoint(); }
			return;
		}
		if (code === 'Equal' || code === 'NumpadAdd' || e.key === '+') { consume(); this.setZoomAroundCursor(1.25); return; }
		if (code === 'Minus' || code === 'NumpadSubtract' || e.key === '-') { consume(); this.setZoomAroundCursor(1 / 1.25); return; }
		if ((code === 'Digit0' || code === 'Numpad0') && !e.shiftKey) { consume(); this.fitImageToView(); return; }

		if (!e.shiftKey && /^Digit[1-9]$/.test(code)) {
			const cur = this.ensureCursor();
			if (cur) { consume(); this.addOrReplacePoint(cur.x, cur.y, Number(code.charAt(5)) - 1); }
			return;
		}

		if (code === 'KeyB') { consume(); this.tightRoi(e.shiftKey ? 25 : 0); return; }
		if (code === 'KeyT') {
			consume();
			if (e.shiftKey) { this.switchTab('test'); void this.runRemoteTest(); }
			else { this.runLocalTest(false); }
			return;
		}
		if (e.shiftKey) { return; }

		switch (code) {
			case 'KeyQ': consume(); this.setTool('pick'); break;
			case 'KeyW': consume(); this.setTool('rect'); break;
			case 'KeyE': consume(); this.setTool('crop'); break;
			case 'KeyH': consume(); this.setTool('pan'); break;
			case 'KeyK': consume(); this.setTool('remote'); break;
			case 'KeyG': consume(); this.toggleGrid(); break;
			case 'KeyM': consume(); this.toggleMask(); break;
			case 'KeyP': consume(); this.toggleShowPoints(); break;
			case 'KeyR': consume(); this.rotateActiveImage90(); break;
			case 'KeyN': consume(); this.switchTab('pick'); this.featNameInput.focus(); this.featNameInput.select(); break;
			case 'KeyA': {
				const cur = this.ensureCursor();
				if (cur) { consume(); this.addOrReplacePoint(cur.x, cur.y); }
				break;
			}
			case 'KeyD': consume(); this.deleteSelectedPoint(); break;
			case 'KeyX': consume(); this.toggleSelectedPointEnabled(); break;
			case 'KeyS': consume(); this.setSelectedPointAsAnchor(); break;
			case 'KeyC': consume(); void this.copyCode(this.codeOutput.value); break;
			case 'KeyF': consume(); this.setFullScreenRect(); break;
		}
	}

	private renderFilmstrip(): void {
		this.filmstripDisposables.clear();
		clearNode(this.filmstrip);
		clearNode(this.diffSelect);
		append(this.diffSelect, mkOpt('', '对比:无'));
		this.filmstrip.classList.toggle('hidden', this.images.length === 0);
		for (const img of this.images) {
			const thumb = append(this.filmstrip, $(`.al2-ca-thumb${img.id === this.activeImageId ? '.active' : ''}`, { title: `${img.name} (${img.width}×${img.height})` }));
			append(thumb, $('img', { src: this.getThumbUrl(img), alt: img.name }));
			append(thumb, $('.al2-ca-thumb-lbl')).textContent = img.name;
			const acts = append(thumb, $('.al2-ca-thumb-acts'));
			const bDiff = append(acts, $('button.al2-ca-thumb-btn', { title: '设为对比图' }));
			bDiff.textContent = '⇄';
			this.filmstripDisposables.add(addDisposableListener(bDiff, 'click', (e: MouseEvent) => {
				e.stopPropagation();
				this.diffImageId = this.diffImageId === img.id ? '' : img.id;
				this.diffSelect.value = this.diffImageId;
				this.diffCache = null;
				this.scheduleRender();
			}));
			const bDel = append(acts, $('button.al2-ca-thumb-btn', { title: '移除' }));
			bDel.textContent = '×';
			this.filmstripDisposables.add(addDisposableListener(bDel, 'click', (e: MouseEvent) => { e.stopPropagation(); this.removeImage(img.id); }));
			this.filmstripDisposables.add(addDisposableListener(thumb, 'click', () => { this.selectImage(img.id, false); this.focusCanvas(); }));
			if (img.id !== this.activeImageId) {
				append(this.diffSelect, mkOpt(img.id, img.name));
			}
		}
		this.diffSelect.value = this.diffImageId;
	}

	private selectImage(id: string, fit: boolean): void {
		const prev = this.getActiveImage();
		this.activeImageId = id;
		this.evictInactiveRgba();
		if (this.diffImageId === id) { this.diffImageId = ''; }
		this.diffCache = null;
		this.maskCache = null;
		this.clearMatchResult();
		this.kbAnchor = null;
		const img = this.getActiveImage();
		if (img) {
			this.imageStatus.textContent = `图像: ${img.name} · ${img.width}×${img.height}`;
			const sizeChanged = !prev || prev.width !== img.width || prev.height !== img.height;
			if (!this.rangeManual || sizeChanged) {
				if (sizeChanged && this.points.length === 0) {
					this.rangeManual = false;
				}
				this.syncRangeInput(true);
			}
			if (fit || sizeChanged) { this.fitImageToView(); }
			if (isAnchorFormat(this.getFormat()) && !this.devWidthInput.value) {
				this.devWidthInput.value = String(img.width);
				this.devHeightInput.value = String(img.height);
			}
		} else {
			this.imageStatus.textContent = '图像: -';
		}
		this.renderFilmstrip();
		this.maybeRegenerateCode();
		this.scheduleRender();
	}

	private removeImage(id: string): void {
		const idx = this.images.findIndex(i => i.id === id);
		if (idx < 0) { return; }
		const [rem] = this.images.splice(idx, 1);
		this.releaseImageBuffers(rem);
		if (this.diffImageId === id) { this.diffImageId = ''; }
		if (this.activeImageId === id) {
			this.selectImage(this.images[Math.max(0, idx - 1)]?.id ?? '', true);
		} else {
			this.renderFilmstrip();
			this.scheduleRender();
		}
	}

	private decodeImage(name: string, dataUrl: string): void {
		const el = new this.window.Image();
		el.onload = () => {
			const c = makeOffscreen(this.window.document, el.naturalWidth, el.naturalHeight);
			const ctx = c.getContext('2d')!;
			ctx.drawImage(el, 0, 0);
			const loaded: LoadedImage = {
				id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
				name,
				width: el.naturalWidth,
				height: el.naturalHeight,
				canvas: c,
			};
			const had = Boolean(this.getActiveImage());
			this.images.unshift(loaded);
			this.selectImage(loaded.id, !had);
			if (this.pruneImageHistory()) {
				this.renderFilmstrip();
			}
			this.showToast(`已加载: ${name} (${loaded.width}×${loaded.height})`);
		};
		el.onerror = () => this.showToast(`图片解码失败: ${name}`, 'error');
		el.src = dataUrl;
	}

	private readBlob(file: File): void {
		if (!file.type.startsWith('image/')) { return; }
		const reader = new FileReader();
		reader.onload = () => {
			if (typeof reader.result === 'string') { this.decodeImage(file.name || 'paste.png', reader.result); }
		};
		reader.readAsDataURL(file);
	}

	private rotateActiveImage90(): void {
		const img = this.getActiveImage();
		if (!img) { return; }
		const nw = img.height;
		const nh = img.width;
		const c = makeOffscreen(this.window.document, nw, nh);
		const ctx = c.getContext('2d')!;
		ctx.translate(nw / 2, nh / 2);
		ctx.rotate(Math.PI / 2);
		ctx.drawImage(img.canvas, -img.width / 2, -img.height / 2);
		const oldCanvas = img.canvas;
		img.canvas = c;
		img.width = nw;
		img.height = nh;
		img.rgba = undefined;
		img.thumbUrl = undefined;
		oldCanvas.width = 0;
		oldCanvas.height = 0;
		this.diffCache = null;
		this.maskCache = null;
		this.clearMatchResult();
		this.kbAnchor = null;
		this.rangeManual = false;
		this.syncRangeInput(true);
		this.imageStatus.textContent = `图像: ${img.name} · ${nw}×${nh}`;
		this.fitImageToView();
		this.renderFilmstrip();
	}

	private async saveActiveImage(): Promise<void> {
		const img = this.getActiveImage();
		if (!img) { this.showToast('当前没有可保存的图片', 'warn'); return; }
		const base = img.name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]/g, '_') || 'screenshot';
		const proj = this.service.getActiveProject();
		try {
			const uri = await this.fileDialogService.showSaveDialog({
				defaultUri: proj ? toFileUri(joinFsPath(proj.rootPath, `${base}.png`)) : undefined,
				filters: [{ name: 'PNG 图片', extensions: ['png'] }],
			});
			if (!uri) { return; }
			await this.service.allowUserSelectedPaths([uri.fsPath]);
			await this.service.backend.savePngBase64(uri.fsPath, img.canvas.toDataURL('image/png'));
			this.showToast(`已保存图片: ${baseNameFsPath(uri.fsPath)}`);
		} catch (err) {
			const msg = errorMessage(err);
			this.notificationService.error(`保存图片失败: ${msg}`);
			this.showToast(`保存失败: ${msg}`, 'error');
		}
	}

	private async captureScreenshot(): Promise<void> {
		if (this.capturing) { return; }
		const devId = this.deviceSelect.value || this.targetDeviceId || this.service.getActiveDevice()?.id;
		const dev = devId ? this.service.getDeviceById(devId) : undefined;
		if (!dev) { this.showToast('没有可用设备，请先连接设备或启动模拟器。', 'error'); return; }
		this.capturing = true;
		this.btnCapture.disabled = true;
		this.captureStatus.textContent = `正在从 ${dev.name} 截图...`;
		try {
			const res = await this.service.backend.captureScreenshot(dev.id);
			const now = new Date();
			const label = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')} (${res.method.toUpperCase()})`;
			this.decodeImage(label, `data:${res.mimeType ?? 'image/png'};base64,${res.pngBase64}`);
			this.captureStatus.textContent = `截图成功 (${(res.bytes / 1024).toFixed(0)} KB · ${res.method})`;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.captureStatus.textContent = `截图失败: ${msg}`;
			this.service.logError(`图色助手截图失败 [${dev.name}]`, err);
			this.showToast(`截图失败: ${msg}`, 'error');
		} finally {
			this.capturing = false;
			this.btnCapture.disabled = false;
			if (this.isVisible() && this.input && this.group.isActive(this.input)) {
				this.focusCanvas();
			}
		}
	}

	private async importImages(): Promise<void> {
		try {
			const picked = await this.fileDialogService.showOpenDialog({
				canSelectMany: true,
				filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'webp'] }],
				openLabel: '载入到图色助手',
			});
			if (!picked || picked.length === 0) { return; }
			await this.service.allowUserSelectedPaths(picked.map(u => u.fsPath));
			for (const uri of picked) {
				const b64 = await this.service.backend.readFileBase64(uri.fsPath);
				const ext = baseNameFsPath(uri.fsPath).split('.').pop()?.toLowerCase() ?? 'png';
				const mime = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
				this.decodeImage(baseNameFsPath(uri.fsPath), `data:${mime};base64,${b64}`);
			}
		} catch (err) {
			const msg = errorMessage(err);
			this.notificationService.error(`导入图片失败: ${msg}`);
			this.showToast(`导入图片失败: ${msg}`, 'error');
		}
	}

	private clearCrop(): void {
		if (this.kbAnchor?.kind === 'crop') { this.kbAnchor = null; }
		this.cropRect = null;
		this.cropBar.classList.add('hidden');
		this.updateLoupe();
		this.scheduleRender();
	}

	private updateCropBar(): void {
		if (!this.cropRect) { this.cropBar.classList.add('hidden'); return; }
		const r = normalizeRect(this.cropRect);
		this.cropInfo.textContent = `裁图: ${r.x1},${r.y1} → ${r.x2},${r.y2} (${r.x2 - r.x1 + 1}×${r.y2 - r.y1 + 1})`;
		this.cropBar.classList.remove('hidden');
	}

	private async saveCrop(quickToRes: boolean): Promise<void> {
		const img = this.getActiveImage();
		if (!img || !this.cropRect) { return; }
		try {
			const r = clampRect(this.cropRect, img.width, img.height);
			const w = r.x2 - r.x1 + 1;
			const h = r.y2 - r.y1 + 1;
			const c = makeOffscreen(this.window.document, w, h);
			const cctx = c.getContext('2d')!;
			cctx.drawImage(img.canvas, r.x1, r.y1, w, h, 0, 0, w, h);
			if (this.cropTransparentCheck?.checked) {
				const idata = cctx.getImageData(0, 0, w, h);
				const d = idata.data;
				const corners = [
					0,
					(w - 1) * 4,
					(h - 1) * w * 4,
					((h - 1) * w + (w - 1)) * 4,
				];
				let bgR = 0, bgG = 0, bgB = 0;
				for (const off of corners) { bgR += d[off]; bgG += d[off + 1]; bgB += d[off + 2]; }
				bgR = Math.round(bgR / 4);
				bgG = Math.round(bgG / 4);
				bgB = Math.round(bgB / 4);
				const tol = 8;
				for (let i = 0; i < d.length; i += 4) {
					if (Math.abs(d[i] - bgR) <= tol && Math.abs(d[i + 1] - bgG) <= tol && Math.abs(d[i + 2] - bgB) <= tol) {
						d[i + 3] = 0;
					}
				}
				cctx.putImageData(idata, 0, 0);
			}
			const dataUrl = c.toDataURL('image/png');
			c.width = 0;
			c.height = 0;
			const fileName = `${(this.featNameInput.value.trim() || 'template').replace(/[^a-zA-Z0-9_\u4e00-\u9fa5]/g, '_')}.png`;
			const proj = this.service.getActiveProject();
			let dest: string | undefined;
			if (quickToRes && proj) {
				dest = joinFsPath(proj.rootPath, 'res', fileName);
				if (await this.service.backend.fileExists(dest)) {
					const confirm = await this.dialogService.confirm({
						type: 'warning',
						message: `模板图片 res/${fileName} 已存在，是否覆盖？`,
						detail: dest,
						primaryButton: '覆盖',
					});
					if (!confirm.confirmed) {
						return;
					}
				}
			} else {
				const uri = await this.fileDialogService.showSaveDialog({
					defaultUri: proj ? toFileUri(joinFsPath(proj.rootPath, 'res', fileName)) : undefined,
					filters: [{ name: 'PNG 图片', extensions: ['png'] }],
				});
				dest = uri?.fsPath;
				if (dest) {
					await this.service.allowUserSelectedPaths([dest]);
				}
			}
			if (dest) {
				await this.service.backend.savePngBase64(dest, dataUrl);
				this.templateImageName = baseNameFsPath(dest);
				this.templateNameInput.value = this.templateImageName;
				this.templateThumb.src = dataUrl;
				this.templateThumb.classList.remove('hidden');
				this.maybeRegenerateCode();
				this.showToast(`已保存: ${this.templateImageName}`);
				void this.service.refreshProjects();
			}
			this.clearCrop();
		} catch (err) {
			const msg = errorMessage(err);
			this.notificationService.error(`保存裁图失败: ${msg}`);
			this.showToast(`保存裁图失败: ${msg}`, 'error');
		}
	}

	private syncSelectedPointEditor(): void {
		const idx = this.points.findIndex(p => p.id === this.selectedPointId);
		if (idx < 0) {
			this.ptEditor.classList.add('hidden');
			return;
		}
		const pt = this.points[idx];
		const anchor = this.points.find(p => p.enabled);
		const rel = anchor ? ` Δ(${pt.x - anchor.x},${pt.y - anchor.y})` : '';
		this.ptEditorTitle.textContent = `#${idx} (${pt.x},${pt.y})${rel}`;
		this.ptEditorHex.value = normalizeHex(pt.hex);
		this.ptEditorCast.value = pt.cast ?? '';
		this.ptEditorCast.placeholder = this.prefs.allOffset;
		this.ptEditorNeg.checked = Boolean(pt.negate);
		this.ptEditorAlts.value = pt.alts ?? '';
		this.ptEditor.classList.remove('hidden');
	}

	private renderPointsList(scrollSelected = false, skipEditorSync = false): void {
		this.ptCountTab.textContent = String(this.points.length);
		clearNode(this.pointsTbody);
		this.pointsEmptyEl.classList.toggle('hidden', this.points.length > 0);
		if (this.points.length === 0) {
			this.ptEditor.classList.add('hidden');
			return;
		}
		const anchor = this.points.find(p => p.enabled);
		const showAnchor = isAnchorFormat(this.getFormat());
		const showOffset = this.prefs.showOffsetColumn;
		const brushMode = this.prefs.brushMode;

		this.points.forEach((pt, idx) => {
			const isAnchor = !showAnchor && anchor?.id === pt.id;
			const isSelected = pt.id === this.selectedPointId;
			const hex = normalizeHex(pt.hex);
			const rgb = hexToRgb(hex);
			const lum = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
			const effOffset = pt.cast ?? this.prefs.allOffset;

			const tr = append(this.pointsTbody, $(`tr.al2-sgh-row${isAnchor ? '.anchor' : ''}${pt.enabled ? '' : '.disabled'}${isSelected ? '.selected' : ''}`, { 'data-pt-id': pt.id }));

			// 1. 序号
			const tdIdx = append(tr, $('td.col-idx.al2-mono'));
			tdIdx.textContent = isAnchor ? `${idx}★` : String(idx);

			// 2. 锚点 (L/C/R, visible on anchor format)
			const tdAnchor = append(tr, $(`td.col-anchor${showAnchor ? '' : '.hidden'}`));
			const selA = append(tdAnchor, $('select.al2-sgh-anchor-sel')) as HTMLSelectElement;
			for (const k of ['L', 'C', 'R'] as AnchorKind[]) { append(selA, mkOpt(k, k)); }
			selA.value = pt.anchor ?? assignAnchorKind(pt.x, pt.devWidth ?? this.getDevWidth());
			selA.addEventListener('click', e => e.stopPropagation());
			selA.addEventListener('change', e => {
				e.stopPropagation();
				this.pushUndo();
				pt.anchor = selA.value as AnchorKind;
				this.maybeRegenerateCode();
				this.scheduleRender();
			});

			// 3. 坐标
			const tdCoord = append(tr, $('td.col-coord.al2-mono', {
				title: anchor ? `相对首点 Δ(${pt.x - anchor.x}, ${pt.y - anchor.y})；双击居中` : '双击居中',
			}));
			tdCoord.textContent = `${pt.x},${pt.y}`;
			tdCoord.addEventListener('dblclick', e => {
				e.stopPropagation();
				this.selectedPointId = pt.id;
				this.centerOnPoint(pt.x, pt.y);
				this.renderPointsList();
			});

			// 4. 颜色 (SGH BrushMode 0 colors text directly; BrushMode 1 keeps neutral text)
			const tdColor = append(tr, $('td.col-color.al2-mono', { title: `#${hex} / 0x${hex}` }));
			const colorSpan = append(tdColor, $('span.al2-sgh-color-txt'));
			colorSpan.textContent = `#${hex}`;
			if (brushMode === 0) {
				colorSpan.style.color = `#${hex}`;
				colorSpan.classList.toggle('dark-tint', lum < 52);
				colorSpan.classList.add('colored');
			}
			if (pt.negate) {
				const tag = append(tdColor, $('span.al2-sgh-flag'));
				tag.textContent = '!';
			}
			if (pt.alts) {
				const tag = append(tdColor, $('span.al2-sgh-flag'));
				tag.textContent = '|';
				tag.title = pt.alts;
			}
			tdColor.addEventListener('dblclick', e => {
				e.stopPropagation();
				this.selectedPointId = pt.id;
				this.syncSelectedPointEditor();
				this.ptEditorHex.focus();
				this.ptEditorHex.select();
			});

			// 5. 偏色 (collapsible via Config / toolbar button)
			const tdOffset = append(tr, $(`td.col-offset.al2-mono${showOffset ? '' : '.hidden'}`, {
				title: pt.cast !== undefined ? '单点偏色（双击修改）' : '沿用全局偏色（双击修改）',
			}));
			tdOffset.textContent = effOffset;
			if (pt.cast === undefined) { tdOffset.classList.add('inherited'); }
			tdOffset.addEventListener('dblclick', e => {
				e.stopPropagation();
				this.openOffsetModal(pt.id);
			});

			// 6. 状态 checkbox (SGH BrushMode 1 tints checkbox cell with pixel color)
			const tdState = append(tr, $('td.col-state'));
			const chkWrap = append(tdState, $('label.al2-sgh-chk-wrap'));
			if (brushMode === 1) {
				chkWrap.style.background = `#${hex}`;
				chkWrap.classList.add('colored');
			}
			const en = append(chkWrap, $('input', { type: 'checkbox' })) as HTMLInputElement;
			en.checked = pt.enabled;
			chkWrap.addEventListener('click', e => e.stopPropagation());
			en.addEventListener('change', e => {
				e.stopPropagation();
				this.pushUndo();
				pt.enabled = en.checked;
				this.onPointsMutated();
			});

			tr.addEventListener('click', () => {
				this.selectedPointId = pt.id;
				this.maskCache = null;
				this.renderPointsList();
				this.scheduleRender();
			});
			tr.addEventListener('contextmenu', e => {
				e.preventDefault();
				e.stopPropagation();
				this.selectedPointId = pt.id;
				this.renderPointsList();
				this.showRowContextMenu(e, pt);
			});

			if (scrollSelected && isSelected) {
				tr.scrollIntoView({ block: 'nearest' });
			}
		});

		if (!skipEditorSync) {
			this.syncSelectedPointEditor();
		}
	}

	private showRowContextMenu(e: MouseEvent, pt: ColorPoint): void {
		const hex = normalizeHex(pt.hex);
		const actions: IAction[] = [
			new Action('copyCoord', '复制坐标', undefined, true, () => this.copyText(`${pt.x},${pt.y}`, `已复制坐标 ${pt.x},${pt.y}`)),
			new Action('copyColor', '复制颜色值', undefined, true, () => this.copyText(`#${hex}`, `已复制颜色 #${hex}`)),
			new Action('copyHex0x', '复制 0x 颜色值', undefined, true, () => this.copyText(`0x${hex}`, `已复制 0x${hex}`)),
			new Separator(),
			new Action('addOffset', '添加偏色...', undefined, true, () => this.openOffsetModal(pt.id)),
			new Action('getOffset', '计算偏色', undefined, this.points.length >= 2, () => this.computeOffsetForSelected(pt.id)),
			new Separator(),
			new Action('setAnchor', '设为首点锚点 ★', undefined, this.points[0]?.id !== pt.id, () => this.setSelectedPointAsAnchor(pt.id)),
			new Action('toggleNeg', pt.negate ? '✓ 反色 (!)' : '反色 (!)', undefined, true, () => {
				this.pushUndo();
				pt.negate = !pt.negate;
				this.onPointsMutated();
			}),
			new Action('toggleEn', pt.enabled ? '禁用此点' : '启用此点', undefined, true, () => this.toggleSelectedPointEnabled(pt.id)),
			new Action('delPt', '删除此点', undefined, true, () => this.deleteSelectedPoint(pt.id)),
			new Separator(),
			new Action('clearAll', '清空列表', undefined, this.points.length > 0, () => this.clearPoints()),
		];
		this.contextMenuService.showContextMenu({
			getAnchor: () => ({ x: e.clientX, y: e.clientY }),
			getActions: () => actions,
		});
	}

	private maybeRegenerateCode(): void {
		if (!this.prefs.autoGenerate) { return; }
		this.regenerateCode();
	}

	private generateCodeNow(): void {
		const raw = this.rangeInput.value.trim();
		if (raw) {
			const parsed = parseRangeText(raw);
			if (parsed) {
				this.rangeManual = parsed.manual;
				this.rect = parsed.rect;
			}
		}
		this.syncRangeInput(false);
		const fmt = this.getFormat();
		const active = this.points.filter(p => p.enabled);
		if (active.length === 0 && !isRectOnlyFormat(fmt)) {
			this.showToast('请先至少选取 1 个启用状态的颜色点', 'warn');
			this.codeOutput.value = '';
			return;
		}
		this.regenerateCode();
		this.scheduleRender();
	}

	private regenerateCode(): void {
		const img = this.getActiveImage();
		const fmt = this.getFormat();
		const active = this.points.filter(p => p.enabled);
		if (active.length === 0 && !isRectOnlyFormat(fmt)) {
			this.lastFeature = '';
			this.codeOutput.value = '';
			clearNode(this.warningsBox);
			this.warningsBox.classList.add('hidden');
			return;
		}
		const defaults = this.service.getColorAssistantDefaults();
		const out = generateVisionCode({
			name: this.featNameInput.value,
			rect: this.resolveEffectiveRect(),
			points: this.points,
			sim: this.getSim(),
			order: this.getOrder(),
			defaultCast: this.getDefaultCast(),
			format: fmt,
			templateImageName: this.templateImageName || undefined,
			customTemplate: defaults.customTemplate,
			diyFormat: this.prefs.diyFormat,
			devWidth: this.getDevWidth(),
			devHeight: this.getDevHeight(),
			imageWidth: img?.width,
			imageHeight: img?.height,
		});
		this.lastFeature = out.feature;
		this.codeOutput.value = out.code;
		clearNode(this.warningsBox);
		this.warningsBox.classList.toggle('hidden', out.warnings.length === 0);
		for (const w of out.warnings) {
			append(this.warningsBox, $('div')).textContent = `⚠ ${w}`;
		}
	}

	private renderMatchDetails(hitIdx: number): void {
		this.selectedHitIndex = hitIdx;
		clearNode(this.matchPoints);
		const img = this.getActiveImage();
		const res = this.lastMatch;
		if (!img || !res) { this.scheduleRender(); return; }
		const matchFmt = this.lastMatchFormat ?? this.getFormat();
		let details = res.points;
		if (res.found && res.allHits?.[hitIdx] && !isCompareFormat(matchFmt, this.prefs.diyFormat) && this.lastFeature) {
			const hit = res.allHits[hitIdx];
			details = parseFeatureString(this.lastFeature).map((pt, i) => {
				const px = hit.x + pt.x;
				const py = hit.y + pt.y;
				const oob = px < 0 || py < 0 || px >= img.width || py >= img.height;
				let actualHex = 'OOB';
				let delta = 765;
				if (!oob) {
					const [r, g, b] = this.readPixel(img, px, py);
					actualHex = rgbToHex(r, g, b);
					delta = colorDescribeError(r, g, b, pt.items);
				}
				return { pointId: String(i), dx: pt.x, dy: pt.y, x: px, y: py, expected: pt.rawColor, actualHex, delta, outOfBounds: oob };
			});
		}
		for (const d of details) {
			const row = append(this.matchPoints, $('.al2-list-item.al2-mono'));
			append(row, $('span')).textContent = `#${d.pointId} (${d.x},${d.y})`;
			const mid = append(row, $('.al2-row'));
			const sw = append(mid, $('span.al2-swatch'));
			sw.style.background = d.outOfBounds ? '#f00' : `#${d.actualHex}`;
			append(mid, $('span')).textContent = `${d.actualHex}/${d.expected}`;
			const ds = append(row, $('span'));
			ds.textContent = `Δ${d.delta}`;
			if (d.delta === 0) { ds.className = 'al2-pill-ok'; }
			else if (d.delta > 60) { ds.className = 'al2-pill-fail'; }
		}
		this.scheduleRender();
	}

	private executeMatchOnImage(img: LoadedImage, fmt: CodeFormat, rect: Rect, activePts: ColorPoint[], collectAllUpTo: number): FeatureMatchResult {
		const rgba = this.getImageRgba(img);
		const cast = this.getDefaultCast();
		const sim = this.getSim();
		const order = this.getOrder();
		if (isAnchorFormat(fmt)) {
			return anchorsCompareColor(rgba, this.getDevWidth(), this.getDevHeight(), activePts, cast, sim);
		}
		if (isSghFormat(fmt) && isCompareFormat(fmt, this.prefs.diyFormat)) {
			return sghCompareColor(rgba, activePts, cast, sim);
		}
		if (isSghFormat(fmt)) {
			return sghFindMultiColor(rgba, rect, activePts, cast, sim, order, { collectAllUpTo });
		}
		if (fmt === 'lazyman-table') {
			const normRect = normalizeLazyManRegion(rect, img.width, img.height, 0);
			if (!normRect) {
				return { found: false, x: -1, y: -1, totalDelta: -1, maxAllowedDelta: 0, elapsedMs: 0, points: [], allHits: [] };
			}
			const { feature: folded } = buildLazyManFoldedFeature(activePts, cast, sim);
			return findFeature(rgba, normRect, folded, 1.0, order, { collectAllUpTo });
		}
		const { feature, absFeature, firstColor } = buildFeatureStrings(activePts, cast);
		if (fmt === 'autolua2-isFeature') {
			return isFeature(rgba, absFeature, sim, this.chkIsFeature255.checked);
		}
		if (fmt === 'autolua2-isColor') {
			const a = activePts[0];
			const res = isFeature(rgba, `${a.x}|${a.y}|${firstColor}`, sim, false);
			res.found = isColor(rgba, a.x, a.y, firstColor, sim);
			res.x = res.found ? a.x : -1;
			res.y = res.found ? a.y : -1;
			res.allHits = res.found ? [{ x: a.x, y: a.y, totalDelta: res.totalDelta }] : [];
			return res;
		}
		if (!isRectInBounds(rect, img.width, img.height)) {
			throw new Error(`区域 [${rect.x1},${rect.y1},${rect.x2},${rect.y2}] 超出图片范围 (${img.width}×${img.height})，AutoLua2 引擎会报 "The coordinates are off screen"`);
		}
		if (fmt === 'autolua2-findColor') {
			const t0 = performance.now();
			const hit = findColor(rgba, rect, firstColor, sim, order);
			return {
				found: hit.x !== -1,
				x: hit.x,
				y: hit.y,
				totalDelta: 0,
				maxAllowedDelta: Math.floor((1 - sim) * 765),
				elapsedMs: performance.now() - t0,
				points: [],
				allHits: hit.x !== -1 ? [{ x: hit.x, y: hit.y, totalDelta: 0 }] : [],
			};
		}
		return findFeature(rgba, rect, feature, sim, order, { collectAllUpTo });
	}

	private runLocalTest(switchTab: boolean): void {
		const img = this.getActiveImage();
		if (!img) { this.showToast('请先截图或载入图片', 'warn'); return; }
		const activePts = this.points.filter(p => p.enabled);
		if (activePts.length === 0) { this.showToast('请先至少选取 1 个启用状态的颜色点', 'warn'); return; }
		if (switchTab) { this.switchTab('test'); }

		const raw = this.rangeInput.value.trim();
		if (raw) {
			const parsed = parseRangeText(raw);
			if (parsed) {
				this.rangeManual = parsed.manual;
				this.rect = parsed.rect;
			}
		}
		this.syncRangeInput(false);
		const rect = this.resolveEffectiveRect();
		const fmt = this.getFormat();
		const cast = this.getDefaultCast();
		const sim = this.getSim();
		const { feature, firstColor } = buildFeatureStrings(activePts, cast);
		const lrFolded = fmt === 'lazyman-table' ? buildLazyManFoldedFeature(activePts, cast, sim) : undefined;
		this.lastFeature = lrFolded ? lrFolded.feature : feature;

		try {
			if (fmt === 'autolua2-getColorCount') {
				if (!isRectInBounds(rect, img.width, img.height)) {
					throw new Error(`区域 [${rect.x1},${rect.y1},${rect.x2},${rect.y2}] 超出图片范围 (${img.width}×${img.height})，AutoLua2 引擎会报 "The coordinates are off screen"`);
				}
				const t0 = performance.now();
				const cnt = getColorCount(this.getImageRgba(img), rect, firstColor, sim);
				this.clearMatchResult();
				this.setTestResult(String(cnt), cnt > 0 ? 'ok' : 'fail');
				this.matchSummary.className = cnt > 0 ? 'al2-pill-ok' : 'al2-pill-fail';
				this.matchSummary.textContent = `[AutoLua2 原生] 匹配像素数: ${cnt} · ${(performance.now() - t0).toFixed(1)} ms`;
				clearNode(this.matchHits);
				clearNode(this.matchPoints);
				this.scheduleRender();
				return;
			}
			const res = this.executeMatchOnImage(img, fmt, rect, activePts, 20);
			this.lastMatch = res;
			this.lastMatchFromTest = true;
			this.lastMatchFormat = fmt;
			this.hidePointsForMatchResult = true;
			this.syncShowPointsButton();

			const compare = isCompareFormat(fmt, this.prefs.diyFormat);
			const retStr = compare ? (res.found ? 'True' : 'False') : (res.found ? `{X=${res.x},Y=${res.y}}` : '{X=-1,Y=-1}');
			this.setTestResult(retStr, res.found ? 'ok' : 'fail');

			const hc = res.allHits?.length ?? 0;
			const modeTag = lrFolded
				? `[lr_compat 逐通道 ±${lrFolded.tol}/0x${lrFolded.tolHex}]`
				: isSghFormat(fmt)
					? '[SGH 逐通道]'
					: '[AutoLua2 原生]';
			this.matchSummary.className = res.found ? 'al2-pill-ok' : 'al2-pill-fail';
			this.matchSummary.textContent = res.found
				? `✓ 命中 ${compare ? 'True' : `${hc >= 20 ? '20+' : hc} 处 · (${res.x},${res.y})`} · ${modeTag} 误差 ${res.totalDelta}/${res.maxAllowedDelta} · ${res.elapsedMs.toFixed(1)} ms`
				: `✗ 未命中 · ${modeTag} 允许 ≤ ${res.maxAllowedDelta} · ${res.elapsedMs.toFixed(1)} ms`;

			clearNode(this.matchHits);
			(res.allHits ?? []).forEach((hit, idx) => {
				const item = append(this.matchHits, $('.al2-list-item.al2-mono'));
				append(item, $('span')).textContent = `#${idx + 1} (${hit.x}, ${hit.y})`;
				append(item, $('span.al2-muted')).textContent = `Δ${hit.totalDelta}`;
				item.addEventListener('click', () => this.renderMatchDetails(idx));
			});
			this.renderMatchDetails(0);
			if (this.activeTab !== 'test') {
				this.showToast(
					res.found ? `测试命中: ${retStr}（按 Esc 恢复显示选取点）` : `测试未命中: ${retStr}（可切换「测试与解析」查看逐点误差）`,
					res.found ? 'info' : 'warn'
				);
			}
		} catch (err) {
			const msg = (err as Error).message;
			this.clearMatchResult();
			this.setTestResult('error', 'fail');
			this.matchSummary.className = 'al2-pill-fail';
			this.matchSummary.textContent = `✗ ${msg}`;
			clearNode(this.matchHits);
			clearNode(this.matchPoints);
			this.scheduleRender();
			this.showToast(msg, 'error');
		}
	}

	private runBatchTest(): void {
		const activePts = this.points.filter(p => p.enabled);
		if (this.images.length === 0 || activePts.length === 0) { this.showToast('需要至少 1 张图片和 1 个点', 'warn'); return; }
		const rect = this.resolveEffectiveRect();
		const fmt = this.getFormat();
		const compare = isCompareFormat(fmt, this.prefs.diyFormat);
		clearNode(this.batchResults);
		for (const img of this.images) {
			const row = append(this.batchResults, $('.al2-list-item'));
			append(row, $('span')).textContent = `${img.name} (${img.width}×${img.height})`;
			const st = append(row, $('span.al2-mono'));
			try {
				const r = this.executeMatchOnImage(img, fmt, rect, activePts, 1);
				st.className = `al2-mono ${r.found ? 'al2-pill-ok' : 'al2-pill-fail'}`;
				st.textContent = r.found
					? (compare ? `✓ True ${r.elapsedMs.toFixed(0)}ms` : `✓ (${r.x},${r.y}) ${r.elapsedMs.toFixed(0)}ms`)
					: `✗ 未命中 ${r.elapsedMs.toFixed(0)}ms`;
			} catch (err) {
				st.className = 'al2-mono al2-pill-fail';
				st.textContent = (err as Error).message;
			}
			row.addEventListener('click', () => { this.selectImage(img.id, false); this.runLocalTest(false); });
		}
	}

	private runParseSnippet(text: string): void {
		this.parseInput.value = text;
		try {
			const img = this.getActiveImage();
			const parsed = parseColorSnippet(text, img ? { x: Math.floor(img.width / 2), y: Math.floor(img.height / 2) } : { x: 0, y: 0 });
			this.pushUndo();
			this.clearMatchResult();
			const preserveZeroCast = this.prefs.allOffset !== '000000';
			this.points = parsed.points.map(p => ({
				...p,
				id: `pt_${this.nextPointSeq++}`,
				cast: p.cast ?? (preserveZeroCast ? '000000' : undefined),
			}));
			this.selectedPointId = this.points[0]?.id ?? '';
			if (parsed.name) { this.featNameInput.value = parsed.name; }
			if (parsed.sim !== undefined) { this.setSimValue(parsed.sim, true); }
			if (parsed.order !== undefined) { this.orderSelect.value = String(parsed.order); }
			if (parsed.devWidth) { this.devWidthInput.value = String(parsed.devWidth); }
			if (parsed.devHeight) { this.devHeightInput.value = String(parsed.devHeight); }
			if (parsed.rect) {
				// Do not silently clamp OOB coordinates so strict AutoLua2 / lr_compat checks remain accurate
				this.rect = normalizeRect(parsed.rect);
				this.rangeManual = true;
			} else {
				this.rangeManual = false;
			}

			const kindToFmt: Partial<Record<typeof parsed.sourceKind, CodeFormat>> = {
				'autolua2-isFeature': 'autolua2-isFeature',
				'autolua2-findColor': 'autolua2-findColor',
				'autolua2-isColor': 'autolua2-isColor',
				'lazyman-table': 'lazyman-table',
				'sgh-dm-find': 'sgh-dm-find',
				'sgh-cd-find': 'sgh-cd-find',
				'sgh-cd-cmp': 'sgh-cd-cmp',
				'sgh-autojs-find': 'sgh-autojs-find',
				'sgh-ec-find': 'sgh-ec-find',
				'sgh-anchors-cmp': 'sgh-anchors-cmp',
				'sgh-anchors-str': 'sgh-anchors-str',
			};
			const nextFmt = kindToFmt[parsed.sourceKind] ?? (parsed.sourceKind === 'raw-feature' && parsed.isAbsolute ? 'sgh-cmpcolor' : 'autolua2-findFeature');
			this.formatSelect.value = nextFmt;
			this.prefs.format = nextFmt;
			if (parsed.points.some(p => p.cast)) {
				this.prefs.showOffsetColumn = true;
				this.btnToggleOffsetCol.classList.add('active');
			}
			this.savePrefs();
			this.syncColumnVisibility();
			this.syncRangeInput(false);

			let note = `已解析 ${parsed.points.length} 个点 (${parsed.sourceKind})`;
			if (img && !parsed.isAbsolute && this.points.length > 0) {
				try {
					const res = this.executeMatchOnImage(img, nextFmt, this.resolveEffectiveRect(), this.points, 10);
					this.lastMatch = res;
					this.lastMatchFromTest = false;
					this.lastMatchFormat = nextFmt;
					this.hidePointsForMatchResult = false;
					this.syncShowPointsButton();
					if (res.found) {
						const dx = res.x - this.points[0].x;
						const dy = res.y - this.points[0].y;
						for (const p of this.points) { p.x += dx; p.y += dy; }
						note += ` · 已定位到 (${res.x},${res.y})`;
					}
				} catch (locErr) {
					note += ` · 未定位: ${(locErr as Error).message}`;
				}
			}
			this.parseStatus.textContent = note;
			this.maskCache = null;
			this.renderPointsList();
			this.regenerateCode();
			this.scheduleRender();
			this.showToast(note);
		} catch (err) {
			const msg = (err as Error).message;
			this.parseStatus.textContent = msg;
			this.showToast(msg, 'error');
		}
	}

	private filterDynamicPoints(): void {
		const a = this.getActiveImage();
		const b = this.getDiffImage();
		if (!a || !b || a.width !== b.width || a.height !== b.height) {
			this.showToast('请先在顶部「对比」中选择同尺寸历史截图', 'warn');
			return;
		}
		this.pushUndo();
		let disabled = 0;
		for (const pt of this.points) {
			if (!pt.enabled) { continue; }
			const [r1, g1, b1] = this.readPixel(a, pt.x, pt.y);
			const [r2, g2, b2] = this.readPixel(b, pt.x, pt.y);
			if (Math.abs(r1 - r2) > this.diffTol || Math.abs(g1 - g2) > this.diffTol || Math.abs(b1 - b2) > this.diffTol) {
				pt.enabled = false;
				disabled++;
			}
		}
		this.onPointsMutated();
		this.showToast(disabled > 0 ? `已禁用 ${disabled} 个动态变化点` : '所有启用点均稳定一致');
	}

	private updateOcrRoiLabel(): void {
		if (!this.ocrRoiLabel) { return; }
		const img = this.getActiveImage();
		const r = this.resolveEffectiveRect();
		const isZero = r.x1 === 0 && r.y1 === 0 && r.x2 === 0 && r.y2 === 0;
		const isFull = isZero || (img ? (r.x1 === 0 && r.y1 === 0 && r.x2 >= img.width - 1 && r.y2 >= img.height - 1) : false);
		if (isFull) {
			this.ocrRoiLabel.textContent = img ? `ROI: 全屏 (${img.width}×${img.height})` : 'ROI: 全屏';
		} else {
			const w = Math.max(1, r.x2 - r.x1 + 1);
			const h = Math.max(1, r.y2 - r.y1 + 1);
			this.ocrRoiLabel.textContent = `ROI: ${r.x1},${r.y1}→${r.x2},${r.y2} (${w}×${h})`;
		}
	}

	private getOcrAssertionKeywords(): string[] {
		const raw = this.ocrAssertInput?.value ?? '';
		return raw.split('|').map(s => s.trim().toLowerCase()).filter(Boolean);
	}

	private matchesOcrAssertion(text: string): boolean {
		const kws = this.getOcrAssertionKeywords();
		if (kws.length === 0 || !text) { return false; }
		const lower = text.toLowerCase();
		return kws.some(kw => lower.includes(kw));
	}

	private refreshOcrAssertionUi(): void {
		if (!this.ocrAssertBadge) { return; }
		const kws = this.getOcrAssertionKeywords();
		const joined = this.ocrJoinedOutput?.value ?? '';
		if (kws.length === 0 || (!joined && this.remoteOcrBoxes.length === 0)) {
			this.ocrAssertBadge.classList.add('hidden');
			return;
		}
		const hit = this.matchesOcrAssertion(joined) || this.remoteOcrBoxes.some(b => this.matchesOcrAssertion(b.label));
		this.ocrAssertBadge.className = `al2-ocr-assert-badge ${hit ? 'hit' : 'miss'}`;
		this.ocrAssertBadge.textContent = hit ? '✓ 命中' : '✗ 未命中';
		this.renderOcrBoxList();
	}

	private cropActiveCanvasToBase64(r: Rect): { base64: string; clamped: Rect; width: number; height: number } | null {
		const img = this.getActiveImage();
		if (!img) { return null; }
		const isZero = r.x1 === 0 && r.y1 === 0 && r.x2 === 0 && r.y2 === 0;
		const target = isZero ? { x1: 0, y1: 0, x2: img.width - 1, y2: img.height - 1 } : r;
		const clamped = clampRect(target, img.width, img.height);
		const w = Math.max(1, clamped.x2 - clamped.x1 + 1);
		const h = Math.max(1, clamped.y2 - clamped.y1 + 1);
		const c = makeOffscreen(this.window.document, w, h);
		const ctx = c.getContext('2d')!;
		ctx.drawImage(img.canvas, clamped.x1, clamped.y1, w, h, 0, 0, w, h);
		// Lossless PNG for typical ROIs; high-quality JPEG for huge full-screen captures to keep TCP payload snappy
		const dataUrl = (w * h <= 360000) ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.92);
		c.width = 0;
		c.height = 0;
		const comma = dataUrl.indexOf(',');
		if (comma < 0) { return null; }
		return { base64: dataUrl.slice(comma + 1), clamped, width: w, height: h };
	}

	private clearOcrTest(): void {
		this.remoteOcrBoxes = [];
		this.highlightedOcrIdx = -1;
		if (this.ocrStatusEl) {
			this.ocrStatusEl.className = 'al2-muted al2-ocr-meta';
			this.ocrStatusEl.textContent = '已清空 OCR 测试结果。';
		}
		if (this.ocrJoinedOutput) { this.ocrJoinedOutput.value = ''; }
		if (this.ocrAssertBadge) { this.ocrAssertBadge.classList.add('hidden'); }
		this.renderOcrBoxList();
		this.scheduleRender();
	}

	private renderOcrBoxList(): void {
		if (!this.ocrBoxList) { return; }
		clearNode(this.ocrBoxList);
		if (this.remoteOcrBoxes.length === 0) {
			const empty = append(this.ocrBoxList, $('.al2-muted'));
			empty.textContent = '暂无识别分段。';
			return;
		}
		this.remoteOcrBoxes.forEach((box, idx) => {
			const isHit = this.matchesOcrAssertion(box.label);
			const isActive = idx === this.highlightedOcrIdx;
			const row = append(this.ocrBoxList, $(`.al2-ocr-item${isActive ? '.active' : ''}${isHit ? '.hit' : ''}`));
			const top = append(row, $('.al2-row.between'));
			const left = append(top, $('.al2-row.al2-flex1'));
			const idxEl = append(left, $('span.al2-ocr-idx.al2-mono'));
			idxEl.textContent = `#${idx + 1}`;
			const txtEl = append(left, $('span.al2-ocr-text'));
			txtEl.textContent = box.label || '(空)';
			txtEl.title = box.label;
			const acts = append(top, $('.al2-ocr-actions'));
			const btnCopyTxt = append(acts, mkBtn('词', '.xs', '复制此段识别文本'));
			btnCopyTxt.addEventListener('click', e => {
				e.stopPropagation();
				void this.copyText(box.label, `已复制: ${box.label}`);
			});
			const rectStr = `${box.x}, ${box.y}, ${box.x + box.w}, ${box.y + box.h}`;
			const btnCopyRect = append(acts, mkBtn('框', '.xs', `复制绝对坐标 (${rectStr})`));
			btnCopyRect.addEventListener('click', e => {
				e.stopPropagation();
				void this.copyText(rectStr, `已复制坐标: ${rectStr}`);
			});
			const meta = append(row, $('.al2-ocr-rect.al2-mono'));
			meta.textContent = `(${box.x}, ${box.y}) · ${box.w}×${box.h}`;

			row.addEventListener('mouseenter', () => {
				if (this.highlightedOcrIdx !== idx) {
					this.highlightedOcrIdx = idx;
					this.scheduleRender();
				}
			});
			row.addEventListener('mouseleave', () => {
				if (this.highlightedOcrIdx === idx) {
					this.highlightedOcrIdx = -1;
					this.scheduleRender();
				}
			});
			row.addEventListener('click', () => {
				this.highlightedOcrIdx = idx;
				this.renderOcrBoxList();
				this.scheduleRender();
			});
			row.addEventListener('dblclick', () => {
				this.highlightedOcrIdx = idx;
				this.centerOnPoint(Math.round(box.x + box.w / 2), Math.round(box.y + box.h / 2));
				this.renderOcrBoxList();
			});
		});
	}

	private applyOcrResultToUi(res: IRemoteMatchTestResult, originRect: Rect, source: 'canvas' | 'live'): void {
		this.highlightedOcrIdx = -1;
		this.remoteOcrBoxes = (res.ocrBoxes ?? []).map(b => ({
			label: b.label,
			x: b.x + originRect.x1,
			y: b.y + originRect.y1,
			w: b.w,
			h: b.h,
		}));
		const joined = this.remoteOcrBoxes.map(b => b.label).filter(Boolean).join('\n');
		if (this.ocrJoinedOutput) {
			this.ocrJoinedOutput.value = joined;
		}
		if (this.ocrStatusEl) {
			const srcLabel = source === 'canvas' ? '画布' : '真机实时';
			const modeLabel = res.ocrEngineMode === 'line' ? '极速单行' : 'det+rec';
			const timeLabel = res.elapsedMs !== undefined ? ` · ${res.elapsedMs}ms` : '';
			this.ocrStatusEl.className = `al2-mono al2-ocr-meta ${res.ok ? 'al2-pill-ok' : 'al2-pill-fail'}`;
			this.ocrStatusEl.textContent = res.ok
				? `[${srcLabel}] ${modeLabel}${timeLabel} · 共 ${this.remoteOcrBoxes.length} 段`
				: res.text;
		}
		this.refreshOcrAssertionUi();
		this.renderOcrBoxList();
		this.scheduleRender();
	}

	private async runOcrTabTest(source: 'canvas' | 'live'): Promise<void> {
		if (this.ocrRunning) { return; }
		const devId = this.deviceSelect.value || this.service.getActiveDevice()?.id;
		if (!devId) { this.showToast('请先选择已连接的设备', 'warn'); return; }
		const img = this.getActiveImage();
		if (source === 'canvas' && !img) {
			this.showToast('请先截图或载入一张图片后再识别当前画布', 'warn');
			return;
		}

		const lineOnly = this.ocrModeSelect.value === 'line';
		const padPx = Math.max(0, Math.min(128, Number.parseInt(this.ocrTabPadInput.value, 10) || 0));
		let padRgb: [number, number, number] = [-1, -1, -1];
		if (!this.ocrTabSmartPadCheck.checked) {
			const hex = (this.ocrTabPadColorInput.value || '#ffffff').replace('#', '');
			const parseByte = (s: string) => { const n = Number.parseInt(s, 16); return Number.isFinite(n) ? n : 255; };
			padRgb = [parseByte(hex.slice(0, 2)), parseByte(hex.slice(2, 4)), parseByte(hex.slice(4, 6))];
		}

		const r = this.resolveEffectiveRect();
		const isZero = r.x1 === 0 && r.y1 === 0 && r.x2 === 0 && r.y2 === 0;
		let sendRect = isZero && img ? { x1: 0, y1: 0, x2: img.width - 1, y2: img.height - 1 } : r;
		let ocrImageBase64: string | undefined;
		if (source === 'canvas') {
			const cropped = this.cropActiveCanvasToBase64(sendRect);
			if (!cropped) { this.showToast('裁剪画布区域失败', 'error'); return; }
			sendRect = cropped.clamped;
			ocrImageBase64 = cropped.base64;
		}

		this.ocrRunning = true;
		this.btnOcrCanvas.disabled = true;
		this.btnOcrLive.disabled = true;
		this.remoteOcrBoxes = [];
		this.highlightedOcrIdx = -1;
		this.ocrStatusEl.className = 'al2-muted al2-ocr-meta';
		this.ocrStatusEl.textContent = source === 'canvas'
			? `正在将画布 ROI (${sendRect.x2 - sendRect.x1 + 1}×${sendRect.y2 - sendRect.y1 + 1}) 发送至设备执行 MNN OCR...`
			: '正在真机实时截屏并执行 MNN OCR...';
		this.scheduleRender();

		try {
			const res = await this.service.runRemoteMatchTest(devId, {
				x1: sendRect.x1, y1: sendRect.y1, x2: sendRect.x2, y2: sendRect.y2,
				feature: '', absFeature: '', sim: 1, order: 4,
				mode: lineOnly ? 'autolua2-ocr-line' : 'autolua2-ocr',
				ocrLineOnly: lineOnly,
				ocrPadPx: padPx,
				ocrPadRgb: padRgb,
				ocrImageBase64,
			});
			this.applyOcrResultToUi(res, sendRect, source);
			this.remoteResult.className = `al2-mono ${res.ok ? 'al2-pill-ok' : 'al2-pill-fail'}`;
			this.remoteResult.textContent = res.text;
			this.setTestResult(
				res.ok
					? `${res.ocrBoxes?.length ?? 0} 段${res.elapsedMs !== undefined ? ` / ${res.elapsedMs}ms` : ''}`
					: 'OCR 失败',
				res.ok ? 'ok' : 'fail',
			);
		} finally {
			this.ocrRunning = false;
			this.btnOcrCanvas.disabled = false;
			this.btnOcrLive.disabled = false;
		}
	}

	private async runRemoteTest(): Promise<void> {
		const devId = this.deviceSelect.value || this.service.getActiveDevice()?.id;
		const fmt = this.getFormat();
		const activePts = this.points.filter(p => p.enabled);
		this.remoteOcrBoxes = [];
		this.highlightedOcrIdx = -1;
		this.remoteImageHit = null;
		this.scheduleRender();
		if (!devId) { this.showToast('请先选择目标设备', 'warn'); return; }
		if (fmt !== 'autolua2-ocr' && fmt !== 'autolua2-ocr-line' && fmt !== 'autolua2-findImage' && activePts.length === 0) {
			this.showToast('需要选择设备并至少取 1 个点', 'warn');
			return;
		}
		const img = this.getActiveImage();
		const r = this.resolveEffectiveRect();

		if (fmt === 'autolua2-ocr' || fmt === 'autolua2-ocr-line') {
			const isFull = r.x1 === 0 && r.y1 === 0 && r.x2 === 0 && r.y2 === 0;
			const sendRect = isFull && img ? { x1: 0, y1: 0, x2: img.width - 1, y2: img.height - 1 } : r;
			const padPx = Math.max(0, Math.min(128, Number.parseInt(this.ocrPadInput.value, 10) || 0));
			const hex = (this.ocrPadColorInput.value || '#ffffff').replace('#', '');
			const parseByte = (s: string) => { const n = Number.parseInt(s, 16); return Number.isFinite(n) ? n : 255; };
			const padRgb: [number, number, number] = padPx > 0
				? [parseByte(hex.slice(0, 2)), parseByte(hex.slice(2, 4)), parseByte(hex.slice(4, 6))]
				: [-1, -1, -1];
			this.remoteResult.textContent = fmt === 'autolua2-ocr-line'
				? '正在设备上执行极速单行 OCR 识别...'
				: '正在设备上执行 MNN OCR 识别...';
			const res = await this.service.runRemoteMatchTest(devId, {
				x1: sendRect.x1, y1: sendRect.y1, x2: sendRect.x2, y2: sendRect.y2,
				feature: '', absFeature: '', sim: 1, order: 4, mode: fmt,
				ocrLineOnly: fmt === 'autolua2-ocr-line',
				ocrPadPx: padPx, ocrPadRgb: padRgb,
			});
			this.remoteResult.className = `al2-mono ${res.ok ? 'al2-pill-ok' : 'al2-pill-fail'}`;
			this.remoteResult.textContent = res.text;
			this.applyOcrResultToUi(res, sendRect, 'live');
			return;
		}

		if (fmt === 'autolua2-findImage') {
			const tpl = this.templateNameInput.value.trim() || this.templateImageName;
			if (!tpl) {
				this.remoteResult.className = 'al2-mono al2-pill-fail';
				this.remoteResult.textContent = '请先使用「裁图」保存或填写 res/ 内的模板 PNG 文件名。';
				return;
			}
			const isFull = r.x1 === 0 && r.y1 === 0 && r.x2 === 0 && r.y2 === 0;
			const sendRect = isFull && img ? { x1: 0, y1: 0, x2: img.width - 1, y2: img.height - 1 } : r;
			this.remoteResult.textContent = `正在设备上执行找图 (${tpl})...`;
			const res = await this.service.runRemoteMatchTest(devId, {
				x1: sendRect.x1, y1: sendRect.y1, x2: sendRect.x2, y2: sendRect.y2,
				feature: '', absFeature: '', sim: this.getSim(), order: this.getOrder(),
				mode: 'autolua2-findImage', templatePath: tpl,
			});
			this.remoteResult.className = `al2-mono ${res.ok ? 'al2-pill-ok' : 'al2-pill-fail'}`;
			this.remoteResult.textContent = res.text;
			if (res.findImageHit) {
				const tw = this.templateThumb.naturalWidth > 0 ? this.templateThumb.naturalWidth : 48;
				const th = this.templateThumb.naturalHeight > 0 ? this.templateThumb.naturalHeight : 48;
				this.remoteImageHit = { x: res.findImageHit.x, y: res.findImageHit.y, w: tw, h: th };
				this.scheduleRender();
			}
			return;
		}

		const cast = this.getDefaultCast();
		const sim = this.getSim();
		const { feature, absFeature, firstColor } = buildFeatureStrings(activePts, cast);

		let sendRect = r;
		let sendFeature = feature;
		let sendSim = sim;
		let remoteMode: CodeFormat = isCompareFormat(fmt, this.prefs.diyFormat) ? 'autolua2-isFeature' : 'autolua2-findFeature';
		if (fmt === 'lazyman-table') {
			if (img) {
				const norm = normalizeLazyManRegion(r, img.width, img.height, 0);
				if (!norm) {
					this.remoteResult.className = 'al2-mono al2-pill-fail';
					this.remoteResult.textContent = '区域完全超出当前图像范围，lr_compat 会直接返回未命中。';
					return;
				}
				sendRect = norm;
			} else if (r.x1 === 0 && r.y1 === 0 && r.x2 === 0 && r.y2 === 0) {
				this.remoteResult.className = 'al2-mono al2-pill-fail';
				this.remoteResult.textContent = '全屏范围 0,0,0,0 需先截图以确定设备分辨率。';
				return;
			}
			sendFeature = buildLazyManFoldedFeature(activePts, cast, sim).feature;
			sendSim = 1.0;
			remoteMode = 'autolua2-findFeature';
		} else if (fmt === 'autolua2-isColor') {
			const a = activePts[0];
			if (img && (a.x < 0 || a.y < 0 || a.x >= img.width || a.y >= img.height)) {
				this.remoteResult.className = 'al2-mono al2-pill-fail';
				this.remoteResult.textContent = `点 (${a.x},${a.y}) 超出当前图像范围，已阻止真机调用。`;
				return;
			}
			sendRect = { x1: a.x, y1: a.y, x2: a.x, y2: a.y };
			remoteMode = 'autolua2-isColor';
		} else if (fmt === 'autolua2-findColor') {
			if (img && !isRectInBounds(r, img.width, img.height)) {
				this.remoteResult.className = 'al2-mono al2-pill-fail';
				this.remoteResult.textContent = `区域 [${r.x1},${r.y1},${r.x2},${r.y2}] 超出当前图像范围，已阻止真机调用。`;
				return;
			}
			remoteMode = 'autolua2-findColor';
		} else if (fmt === 'autolua2-isFeature') {
			if (img && activePts.some(p => p.x < 0 || p.y < 0 || p.x >= img.width || p.y >= img.height)) {
				this.remoteResult.className = 'al2-mono al2-pill-fail';
				this.remoteResult.textContent = '存在越界取色点，已阻止真机调用（新版引擎会将越界点按最大误差计入）。';
				return;
			}
		} else if (img && !isCompareFormat(fmt, this.prefs.diyFormat) && !isRectInBounds(r, img.width, img.height)) {
			this.remoteResult.className = 'al2-mono al2-pill-fail';
			this.remoteResult.textContent = `区域 [${r.x1},${r.y1},${r.x2},${r.y2}] 超出当前图像范围，已阻止真机调用。`;
			return;
		}

		this.remoteResult.textContent = isAnchorFormat(fmt)
			? '正在设备上执行原坐标比色测试（提示：真机引擎不含锚点缩放）...'
			: fmt === 'lazyman-table'
				? '正在设备上按 lr_compat 逐通道折算 (sim=1.0) 执行匹配测试...'
				: '正在设备上执行匹配测试...';
		const res = await this.service.runRemoteMatchTest(devId, {
			x1: sendRect.x1, y1: sendRect.y1, x2: sendRect.x2, y2: sendRect.y2,
			feature: sendFeature, absFeature, firstColor, sim: sendSim, order: this.getOrder(), mode: remoteMode,
		});
		this.remoteResult.className = `al2-mono ${res.ok ? 'al2-pill-ok' : 'al2-pill-fail'}`;
		this.remoteResult.textContent = res.text;
	}

	private async runRemoteTap(): Promise<void> {
		const devId = this.deviceSelect.value || this.service.getActiveDevice()?.id;
		const dev = devId ? this.service.getDeviceById(devId) : undefined;
		const hit = this.lastMatch?.found ? this.lastMatch.allHits?.[this.selectedHitIndex] ?? this.lastMatch : undefined;
		const pt = hit && hit.x >= 0 ? hit : this.getActiveAnchor();
		if (!dev || !pt) { this.showToast('请先选择设备并取点/测试获得坐标', 'warn'); return; }
		const c = await this.dialogService.confirm({ message: `确认要在设备 [${dev.name}] 上点击坐标 (${Math.round(pt.x)}, ${Math.round(pt.y)}) 吗？`, primaryButton: '确认点击' });
		if (!c.confirmed) { return; }
		const msg = await this.service.backend.remoteTap(dev.id, pt.x, pt.y);
		this.showToast(msg);
	}

	private async copyText(text: string, toast: string): Promise<void> {
		await this.clipboardService.writeText(text);
		this.showToast(toast);
	}

	private async copyCode(code: string): Promise<void> {
		if (!code) { this.showToast('没有可复制的内容', 'warn'); return; }
		await this.copyText(code, '代码已复制到剪贴板');
	}

	private async insertCode(code: string): Promise<void> {
		if (!code) { this.showToast('没有可插入的内容', 'warn'); return; }
		const res = await this.service.insertCodeIntoLastEditor(code);
		this.showToast(res.message, res.ok ? 'info' : 'warn');
	}

	private async reloadFeatureLibrary(): Promise<void> {
		this.featureLibrary = await this.service.loadFeatureLibrary();
		this.renderFeatureLibrary();
	}

	private async saveCurrentFeature(): Promise<void> {
		const name = this.featNameInput.value.trim();
		if (!name || this.points.length === 0) { this.showToast('请填写特征名称并至少取 1 个点', 'warn'); return; }
		const img = this.getActiveImage();
		this.featureLibrary = await this.service.saveFeatureEntry({
			id: this.activeFeatureId || `feat_${Date.now()}`,
			name,
			rect: this.resolveEffectiveRect(),
			points: this.points.map(p => ({ ...p })),
			sim: this.getSim(),
			order: this.getOrder(),
			defaultCast: this.getDefaultCast(),
			format: this.getFormat(),
			imageWidth: img?.width ?? 0,
			imageHeight: img?.height ?? 0,
			updatedAt: Date.now(),
		});
		this.renderFeatureLibrary();
		this.showToast(`已保存特征「${name}」`);
	}

	private renderFeatureLibrary(): void {
		this.libCount.textContent = String(this.featureLibrary.length);
		clearNode(this.libraryList);
		const q = this.libSearch.value.trim().toLowerCase();
		const list = q ? this.featureLibrary.filter(e => e.name.toLowerCase().includes(q)) : this.featureLibrary;
		if (list.length === 0) {
			append(this.libraryList, $('.al2-muted')).textContent = q ? '无匹配特征' : '特征库为空。';
			return;
		}
		for (const e of list) {
			const item = append(this.libraryList, $('.al2-card'));
			const head = append(item, $('.al2-row.between'));
			append(head, $('strong')).textContent = e.name;
			append(head, $('span.al2-muted')).textContent = `${e.points.filter(p => p.enabled).length} 点 · sim ${e.sim}`;
			const sws = append(item, $('.al2-row.wrap'));
			for (const p of e.points.filter(x => x.enabled).slice(0, 12)) {
				const s = append(sws, $('span.al2-swatch', { title: `${p.x},${p.y} #${p.hex}` }));
				s.style.background = `#${normalizeHex(p.hex)}`;
			}
			const gen = () => generateVisionCode({
				name: e.name,
				rect: e.rect,
				points: e.points,
				sim: e.sim,
				order: e.order,
				defaultCast: e.defaultCast,
				format: e.format,
				customTemplate: this.service.getColorAssistantDefaults().customTemplate,
				diyFormat: this.prefs.diyFormat,
				devWidth: e.points[0]?.devWidth ?? e.imageWidth,
				devHeight: e.points[0]?.devHeight ?? e.imageHeight,
			}).code;
			const acts = append(item, $('.al2-row'));
			append(acts, mkBtn('载入', '.xs.primary')).addEventListener('click', () => {
				this.pushUndo();
				this.clearMatchResult();
				this.activeFeatureId = e.id;
				this.featNameInput.value = e.name;
				this.points = e.points.map(p => ({ ...p }));
				this.selectedPointId = this.points[0]?.id ?? '';
				this.prefs.allOffset = isValidHex6(e.defaultCast) ? e.defaultCast.toUpperCase() : '000000';
				this.setSimValue(e.sim, false);
				this.orderSelect.value = String(e.order);
				if (VALID_FORMATS.has(e.format)) {
					this.formatSelect.value = e.format;
					this.prefs.format = e.format;
				}
				if (e.imageWidth > 0) { this.devWidthInput.value = String(e.points[0]?.devWidth ?? e.imageWidth); }
				if (e.imageHeight > 0) { this.devHeightInput.value = String(e.points[0]?.devHeight ?? e.imageHeight); }
				this.savePrefs();
				this.syncColumnVisibility();
				this.setRect(e.rect, false, true);
				this.renderPointsList();
				this.regenerateCode();
				this.switchTab('pick');
				this.scheduleRender();
			});
			append(acts, mkBtn('复制', '.xs')).addEventListener('click', () => void this.copyCode(gen()));
			append(acts, mkBtn('插入', '.xs')).addEventListener('click', () => void this.insertCode(gen()));
			append(acts, mkBtn('删除', '.xs.danger')).addEventListener('click', async () => {
				this.featureLibrary = await this.service.deleteFeatureEntry(e.id);
				this.renderFeatureLibrary();
			});
		}
	}

	private async exportLibraryLua(): Promise<void> {
		if (this.featureLibrary.length === 0) { this.showToast('特征库为空', 'warn'); return; }
		const lines = ['-- 由 AutoLua2 Studio 图色助手自动导出', 'local M = {'];
		const usedKeys = new Set<string>();
		const isIdent = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
		const luaKeywords = new Set(['and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function', 'goto', 'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then', 'true', 'until', 'while']);
		for (const e of this.featureLibrary) {
			const baseName = e.name.trim() || 'feat';
			let uniqueName = baseName;
			let suffix = 2;
			while (usedKeys.has(uniqueName)) {
				uniqueName = `${baseName}_${suffix++}`;
			}
			usedKeys.add(uniqueName);
			const keyExpr = isIdent.test(uniqueName) && !luaKeywords.has(uniqueName)
				? uniqueName
				: `[${luaQuote(uniqueName)}]`;
			const { feature, absFeature, firstColor, lrOffsets } = buildFeatureStrings(e.points, e.defaultCast);
			lines.push(`    ${keyExpr} = { name = ${luaQuote(e.name)}, rect = { ${e.rect.x1}, ${e.rect.y1}, ${e.rect.x2}, ${e.rect.y2} }, feature = ${luaQuote(feature)}, absFeature = ${luaQuote(absFeature)}, firstColor = ${luaQuote(firstColor)}, offsets = ${luaQuote(lrOffsets)}, sim = ${e.sim}, order = ${e.order} },`);
		}
		lines.push('}', '', 'function M.find(entry)', '    local r = entry.rect', '    return findFeature(r[1], r[2], r[3], r[4], entry.feature, entry.sim, entry.order)', 'end', '', 'return M', '');
		const proj = this.service.getActiveProject();
		try {
			const uri = await this.fileDialogService.showSaveDialog({
				defaultUri: proj ? toFileUri(joinFsPath(proj.rootPath, 'src', 'libs', 'features.lua')) : undefined,
				filters: [{ name: 'Lua', extensions: ['lua'] }],
			});
			if (uri) {
				await this.service.allowUserSelectedPaths([uri.fsPath]);
				await this.service.backend.writeTextFile(uri.fsPath, lines.join('\n'));
				void this.service.refreshProjects();
				this.showToast(`已导出 ${this.featureLibrary.length} 条特征`);
			}
		} catch (err) {
			const msg = errorMessage(err);
			this.notificationService.error(`导出特征库失败: ${msg}`);
			this.showToast(`导出失败: ${msg}`, 'error');
		}
	}

	private async dispatchRemoteGesture(x1: number, y1: number, x2: number, y2: number, isTap: boolean, durationMs: number): Promise<void> {
		const devId = this.deviceSelect.value || this.targetDeviceId || this.service.getActiveDevice()?.id;
		if (!devId) { this.showToast('请先选择目标设备', 'warn'); return; }
		try {
			if (isTap) {
				await this.service.backend.remoteTap(devId, x1, y1);
				this.captureStatus.textContent = `遥控点击 (${x1}, ${y1})`;
			} else {
				await this.service.backend.remoteSwipe(devId, x1, y1, x2, y2, durationMs);
				this.captureStatus.textContent = `遥控滑动 (${x1},${y1}) → (${x2},${y2}) ${durationMs}ms`;
			}
		} catch (err) {
			this.showToast(`遥控失败: ${err instanceof Error ? err.message : String(err)}`, 'error');
		}
	}

	private async sendRemoteKey(keyCode: number, label: string): Promise<void> {
		const devId = this.deviceSelect.value || this.targetDeviceId || this.service.getActiveDevice()?.id;
		if (!devId) { this.showToast('请先选择目标设备', 'warn'); return; }
		try {
			await this.service.backend.remoteKey(devId, keyCode);
			this.captureStatus.textContent = `已发送按键: ${label} (${keyCode})`;
		} catch (err) {
			this.showToast(`按键失败: ${err instanceof Error ? err.message : String(err)}`, 'error');
		}
	}

	private async pickTemplateImage(): Promise<void> {
		const proj = this.service.getActiveProject();
		try {
			const picked = await this.fileDialogService.showOpenDialog({
				defaultUri: proj ? toFileUri(joinFsPath(proj.rootPath, 'res')) : undefined,
				filters: [{ name: 'PNG 模板图', extensions: ['png'] }],
				openLabel: '选择模板图',
			});
			if (!picked?.[0]) { return; }
			const full = picked[0].fsPath;
			await this.service.allowUserSelectedPaths([full]);
			let rel = baseNameFsPath(full);
			if (proj) {
				const resPrefix = `${joinFsPath(proj.rootPath, 'res').replace(/\\/g, '/').toLowerCase()}/`;
				const norm = full.replace(/\\/g, '/');
				if (norm.toLowerCase().startsWith(resPrefix)) {
					rel = norm.slice(resPrefix.length);
				}
			}
			this.templateImageName = rel;
			this.templateNameInput.value = rel;
			this.maybeRegenerateCode();
			await this.refreshTemplateThumb(full);
		} catch (err) {
			const msg = errorMessage(err);
			this.notificationService.error(`选择模板图失败: ${msg}`);
			this.showToast(`选择模板图失败: ${msg}`, 'error');
		}
	}

	private async refreshTemplateThumb(explicitPath?: string): Promise<void> {
		const name = this.templateNameInput.value.trim();
		const proj = this.service.getActiveProject();
		const target = explicitPath ?? (proj && name ? joinFsPath(proj.rootPath, 'res', name) : undefined);
		if (!target) {
			this.templateThumb.classList.add('hidden');
			return;
		}
		try {
			const b64 = await this.service.backend.readFileBase64(target);
			this.templateThumb.src = `data:image/png;base64,${b64}`;
			this.templateThumb.classList.remove('hidden');
		} catch {
			this.templateThumb.classList.add('hidden');
		}
	}

	private toggleLiveMirror(): void {
		if (this.liveMirrorActive) {
			this.stopLiveMirror();
		} else {
			void this.startLiveMirror();
		}
	}

	private stopLiveMirror(): void {
		if (!this.liveMirrorActive) { return; }
		this.liveMirrorActive = false;
		this.liveMirrorToken++;
		this.btnLiveMirror.classList.remove('al2-ca-live-active');
		this.btnLiveMirror.textContent = '实时投屏';
		this.remoteBar.classList.toggle('hidden', this.tool !== 'remote');
		this.captureStatus.textContent = '已停止实时投屏';
	}

	private updateLiveFrame(dataUrl: string): Promise<void> {
		return new Promise(resolve => {
			const el = new this.window.Image();
			el.onload = () => {
				const w = el.naturalWidth;
				const h = el.naturalHeight;
				const liveId = '__live_mirror__';
				const existing = this.images.find(i => i.id === liveId);
				if (existing) {
					const sizeChanged = existing.width !== w || existing.height !== h;
					if (sizeChanged) {
						existing.canvas.width = 0;
						existing.canvas.height = 0;
						existing.canvas = makeOffscreen(this.window.document, w, h);
						existing.width = w;
						existing.height = h;
						existing.thumbUrl = undefined;
					}
					const ctx = existing.canvas.getContext('2d')!;
					ctx.drawImage(el, 0, 0);
					// Avoid full-frame getImageData on every incoming frame; compute lazily if pixels are inspected.
					existing.rgba = undefined;
					if (this.activeImageId !== liveId) {
						this.selectImage(liveId, sizeChanged);
					} else {
						this.diffCache = null;
						this.maskCache = null;
						this.imageStatus.textContent = `图像: 实时投屏 · ${w}×${h}`;
						if (sizeChanged) { this.fitImageToView(); }
						this.scheduleRender();
					}
				} else {
					const c = makeOffscreen(this.window.document, w, h);
					const ctx = c.getContext('2d')!;
					ctx.drawImage(el, 0, 0);
					const loaded: LoadedImage = {
						id: liveId,
						name: '实时投屏',
						width: w,
						height: h,
						canvas: c,
					};
					const had = Boolean(this.getActiveImage());
					this.images.unshift(loaded);
					this.selectImage(liveId, !had);
					if (this.pruneImageHistory()) {
						this.renderFilmstrip();
					}
				}
				resolve();
			};
			el.onerror = () => resolve();
			el.src = dataUrl;
		});
	}

	private async startLiveMirror(): Promise<void> {
		const devId = this.deviceSelect.value || this.targetDeviceId || this.service.getActiveDevice()?.id;
		const dev = devId ? this.service.getDeviceById(devId) : undefined;
		if (!dev) { this.showToast('没有可用设备，请先连接设备。', 'error'); return; }
		if (this.autoRefreshMs > 0) {
			this.autoRefreshMs = 0;
			this.autoRefreshTimer.cancel();
			this.autoRefreshSelect.value = '0';
		}
		this.liveMirrorActive = true;
		const token = ++this.liveMirrorToken;
		this.btnLiveMirror.classList.add('al2-ca-live-active');
		this.btnLiveMirror.textContent = '停止投屏';
		this.remoteBar.classList.remove('hidden');
		let errors = 0;
		while (this.liveMirrorActive && this.liveMirrorToken === token) {
			const t0 = performance.now();
			try {
				const res = await this.service.backend.captureScreenshot(dev.id, { format: 'jpeg', quality: 60, maxWidth: 0, preferDebug: true });
				if (!this.liveMirrorActive || this.liveMirrorToken !== token) { break; }
				errors = 0;
				await this.updateLiveFrame(`data:${res.mimeType ?? 'image/jpeg'};base64,${res.pngBase64}`);
				const dt = Math.max(1, performance.now() - t0);
				const fps = (1000 / dt).toFixed(1);
				this.captureStatus.textContent = `投屏中 ${fps} FPS · ${(res.bytes / 1024).toFixed(0)} KB · ${res.method}`;
				if (dt < 40) {
					await new Promise(r => this.window.setTimeout(r, 40 - dt));
				}
			} catch (err) {
				errors++;
				const msg = err instanceof Error ? err.message : String(err);
				this.captureStatus.textContent = `投屏重试 (${errors}/3): ${msg}`;
				if (errors >= 3) {
					this.showToast(`实时投屏已停止: ${msg}`, 'error');
					this.stopLiveMirror();
					break;
				}
				await new Promise(r => this.window.setTimeout(r, 500));
			}
		}
	}

	protected override setEditorVisible(visible: boolean): void {
		super.setEditorVisible(visible);
		this.editorVisible = visible;
		if (!visible) {
			this.stopLiveMirror();
			this.autoRefreshTimer.cancel();
		} else {
			this.syncAutoRefreshTimer(false);
		}
	}

	override dispose(): void {
		this.stopLiveMirror();
		this.autoRefreshTimer.cancel();
		this.resizeObserver?.disconnect();
		if (this.toastTimer !== null) { this.window.clearTimeout(this.toastTimer); }
		if (this.rafId) { this.window.cancelAnimationFrame(this.rafId); }
		for (const img of this.images) {
			this.releaseImageBuffers(img);
		}
		this.images = [];
		this.diffCache = null;
		this.maskCache = null;
		super.dispose();
	}
}
