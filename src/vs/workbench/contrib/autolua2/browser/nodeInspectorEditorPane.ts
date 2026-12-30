/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/autoLua2.css';
import { $, Dimension, addDisposableListener, append, clearNode, getWindow, scheduleAtNextAnimationFrame } from '../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { DisposableStore, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { UiNodeInfo } from '../../../../platform/autolua2/common/autolua2TypesModel.js';
import { luaQuote } from '../../../../platform/autolua2/common/luaString.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { createAl2Button, errorMessage, fillSelectOptions } from './autoLua2DomHelpers.js';
import { IAutoLua2WorkbenchService } from './autoLua2Service.js';
import { INodeInspectorOpenRequest, NodeInspectorEditorInput } from './nodeInspectorEditorInput.js';

interface IndexedNode {
	readonly id: number;
	readonly node: UiNodeInfo;
	readonly parentId: number | null;
	readonly depth: number;
	readonly children: IndexedNode[];
}

function shortClass(clazz: string): string {
	const idx = clazz.lastIndexOf('.');
	return idx >= 0 ? clazz.slice(idx + 1) : (clazz || 'Node');
}

function buildSelectorExpr(node: UiNodeInfo): string {
	const parts: string[] = ['UiSelector()'];
	if (node.resourceId) {
		parts.push(`:res(${luaQuote(node.resourceId)})`);
	} else if (node.text) {
		parts.push(`:text(${luaQuote(node.text)})`);
	} else if (node.contentDesc) {
		parts.push(`:desc(${luaQuote(node.contentDesc)})`);
	} else {
		if (node.className) { parts.push(`:clazz(${luaQuote(node.className)})`); }
		if (node.clickable) { parts.push(':clickable(true)'); }
	}
	return parts.join('');
}

function buildLuaSnippet(node: UiNodeInfo, selectorOnly: boolean): string {
	const sel = buildSelectorExpr(node);
	if (selectorOnly) {
		return sel;
	}
	return [
		'local root = getRootInActiveWindow()',
		`local ok, node = pcall(function() return root:findOne(${sel}) end)`,
		'if ok and node then',
		'    local b = node.bounds',
		'    tap((b[1] + b[3]) // 2, (b[2] + b[4]) // 2)',
		'end',
	].join('\n');
}

export class NodeInspectorEditorPane extends EditorPane {

	static readonly ID = 'workbench.editors.autolua2.nodeInspectorPane';

	private shell: HTMLElement | undefined;
	private deviceSelect!: HTMLSelectElement;
	private btnCapture!: HTMLButtonElement;
	private searchInput!: HTMLInputElement;
	private clickableOnlyCheck!: HTMLInputElement;
	private statusSpan!: HTMLSpanElement;
	private stageEl!: HTMLElement;
	private canvas!: HTMLCanvasElement;
	private treeEl!: HTMLElement;
	private attrsEl!: HTMLElement;
	private codePre!: HTMLPreElement;
	private selectorOnlyCheck!: HTMLInputElement;
	private btnCopy!: HTMLButtonElement;
	private btnInsert!: HTMLButtonElement;

	private image: HTMLImageElement | undefined;
	private rootIndexed: IndexedNode | undefined;
	private allNodes: IndexedNode[] = [];
	private readonly nodeById = new Map<number, IndexedNode>();
	private readonly expandedIds = new Set<number>();
	private readonly rowById = new Map<number, HTMLElement>();
	private selectedId: number | null = null;
	private hoveredId: number | null = null;
	private capturing = false;
	private disposed = false;

	private readonly filterDebounce = this._register(new RunOnceScheduler(() => this.renderTree(false), 120));
	private readonly mouseMoveRaf = this._register(new MutableDisposable());
	private pendingMouseClient: { x: number; y: number } | undefined;
	private readonly treeDisposables = this._register(new DisposableStore());
	private readonly detailsDisposables = this._register(new DisposableStore());

	// Current canvas draw transform (image -> CSS pixels)
	private drawX = 0;
	private drawY = 0;
	private drawScale = 1;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IAutoLua2WorkbenchService private readonly service: IAutoLua2WorkbenchService,
		@IClipboardService private readonly clipboardService: IClipboardService,
		@ICommandService private readonly commandService: ICommandService,
		@INotificationService private readonly notificationService: INotificationService,
	) {
		super(NodeInspectorEditorPane.ID, group, telemetryService, themeService, storageService);
	}

	protected override createEditor(parent: HTMLElement): void {
		this.shell = append(parent, $('.al2-ni-shell', { tabindex: '-1' }));

		// Toolbar
		const bar = append(this.shell, $('.al2-ni-toolbar'));
		this.deviceSelect = append(bar, $('select.al2-inp.al2-ni-dev-sel', { title: '选择目标设备' })) as HTMLSelectElement;
		const btnRefresh = append(bar, $('button.al2-btn.icon', { title: '刷新 ADB 设备' })) as HTMLButtonElement;
		append(btnRefresh, $('span.codicon.codicon-refresh'));
		this._register(addDisposableListener(btnRefresh, 'click', () => {
			void this.commandService.executeCommand('autolua2.device.refresh');
		}));

		this.btnCapture = createAl2Button(bar, this._store, '抓取屏幕与节点树', () => void this.captureNow(), {
			icon: 'list-tree',
			cls: '.primary',
		});

		this.searchInput = append(bar, $('input.al2-inp.al2-ni-search', {
			type: 'search',
			placeholder: '搜索 text / id / desc / class...',
		})) as HTMLInputElement;
		this._register(addDisposableListener(this.searchInput, 'input', () => this.filterDebounce.schedule()));

		const clkLbl = append(bar, $('label.al2-build-check'));
		this.clickableOnlyCheck = append(clkLbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
		this._register(addDisposableListener(this.clickableOnlyCheck, 'change', () => {
			this.filterDebounce.cancel();
			this.renderTree(false);
			this.drawCanvas();
		}));
		append(clkLbl, $('span')).textContent = '仅可点击';

		this.statusSpan = append(bar, $('span.al2-ni-status.al2-flex1'));
		this.statusSpan.textContent = '点击「抓取屏幕与节点树」开始（优先协议 v2 DumpNode，回退 ADB）';

		// Body
		const body = append(this.shell, $('.al2-ni-body'));
		this.stageEl = append(body, $('.al2-ni-stage'));
		this.canvas = append(this.stageEl, $('canvas.al2-ni-canvas')) as HTMLCanvasElement;
		this._register(addDisposableListener(this.canvas, 'mousemove', (e: MouseEvent) => this.onCanvasMouseMove(e)));
		this._register(addDisposableListener(this.canvas, 'mouseleave', () => {
			this.pendingMouseClient = undefined;
			this.mouseMoveRaf.clear();
			if (this.hoveredId !== null) {
				this.hoveredId = null;
				this.drawCanvas();
			}
		}));
		this._register(addDisposableListener(this.canvas, 'click', (e: MouseEvent) => this.onCanvasClick(e)));

		const side = append(body, $('.al2-ni-side'));
		append(side, $('.al2-ni-sec-title')).textContent = '控件树';
		this.treeEl = append(side, $('.al2-ni-tree'));

		append(side, $('.al2-ni-sec-title')).textContent = '节点属性（点击值复制）';
		this.attrsEl = append(side, $('.al2-ni-attrs'));

		const codeHdr = append(side, $('.al2-ni-sec-title.row'));
		append(codeHdr, $('span')).textContent = 'UiSelector 代码';
		const selOnlyLbl = append(codeHdr, $('label.al2-build-check.xs'));
		this.selectorOnlyCheck = append(selOnlyLbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
		this._register(addDisposableListener(this.selectorOnlyCheck, 'change', () => this.renderCode()));
		append(selOnlyLbl, $('span')).textContent = '仅选择器';

		this.codePre = append(side, $('pre.al2-ni-code')) as HTMLPreElement;
		const codeBtns = append(side, $('.al2-row.al2-ni-code-btns'));
		this.btnCopy = createAl2Button(codeBtns, this._store, '复制代码', () => {
			const text = this.codePre.textContent ?? '';
			if (!text) { return; }
			this.clipboardService.writeText(text).then(() => {
				this.notificationService.status('已复制 UiSelector 代码', { hideAfter: 2000 });
			}, err => this.notificationService.error(`复制代码失败: ${errorMessage(err)}`));
		}, { icon: 'copy', cls: '.al2-flex1' });

		this.btnInsert = createAl2Button(codeBtns, this._store, '插入编辑器', () => {
			const text = this.codePre.textContent ?? '';
			if (!text) { return; }
			this.service.insertCodeIntoLastEditor(text).then(res => {
				if (res.ok) { this.notificationService.info(res.message); }
				else { this.notificationService.warn(res.message); }
			}, err => this.notificationService.error(`插入编辑器失败: ${errorMessage(err)}`));
		}, { icon: 'arrow-right', cls: '.primary.al2-flex1' });

		this._register(this.service.onDidChange(() => this.syncDevices()));
		this._register(this.service.onDidNodeInspectorRequest(req => this.applyRequest(req)));

		this.syncDevices();
		this.renderTree(false);
		this.renderDetails();
		this.renderCode();
	}

	private syncDevices(preferredId?: string): void {
		const devices = this.service.getDevices();
		const prev = preferredId ?? this.deviceSelect.value;
		const target = devices.find(d => d.id === prev)
			?? this.service.getActiveDevice()
			?? devices.find(d => Boolean(d.adbSerial))
			?? devices[0];
		fillSelectOptions(
			this.deviceSelect,
			devices.map(d => {
				const tag = d.connected ? '协议 v2' : d.adbSerial ? 'ADB' : '未连接';
				return { value: d.id, label: `${d.name} (${tag})` };
			}),
			target?.id,
			'无可用设备',
		);
	}

	private indexTree(root: UiNodeInfo | null): void {
		this.allNodes = [];
		this.nodeById.clear();
		this.expandedIds.clear();
		this.selectedId = null;
		this.hoveredId = null;
		if (!root) {
			this.rootIndexed = undefined;
			return;
		}
		let seq = 1;
		const walk = (node: UiNodeInfo, parentId: number | null, depth: number): IndexedNode => {
			const id = seq++;
			const indexed: IndexedNode = { id, node, parentId, depth, children: [] };
			this.allNodes.push(indexed);
			this.nodeById.set(id, indexed);
			if (depth <= 2) {
				this.expandedIds.add(id);
			}
			for (const child of node.children) {
				indexed.children.push(walk(child, id, depth + 1));
			}
			return indexed;
		};
		this.rootIndexed = walk(root, null, 0);
	}

	private async captureNow(): Promise<void> {
		if (this.capturing) { return; }
		const deviceId = this.deviceSelect.value;
		if (!deviceId) {
			this.notificationService.warn('请先选择一个已连接调试服务或关联 ADB 的设备。');
			return;
		}
		this.capturing = true;
		this.btnCapture.disabled = true;
		this.statusSpan.textContent = '正在抓取屏幕截图与控件树...';
		try {
			const res = await this.service.backend.dumpUiHierarchy(deviceId);
			if (this.disposed) { return; }
			this.indexTree(res.root);
			await new Promise<void>((resolve, reject) => {
				const img = new this.window.Image();
				img.onload = () => {
					this.image = img;
					resolve();
				};
				img.onerror = () => reject(new Error('截图解码失败'));
				img.src = `data:${res.mimeType ?? 'image/png'};base64,${res.pngBase64}`;
			});
			if (this.disposed) { return; }
			const via = res.method === 'debug' ? '协议 v2' : 'ADB';
			this.statusSpan.textContent = `已抓取 ${this.allNodes.length} 个节点 (${via}) · ${this.image?.naturalWidth ?? 0}×${this.image?.naturalHeight ?? 0}`;
			this.renderTree(false);
			this.renderDetails();
			this.renderCode();
			this.drawCanvas();
		} catch (err) {
			if (this.disposed) { return; }
			const msg = errorMessage(err);
			this.statusSpan.textContent = `抓取失败: ${msg}`;
			this.notificationService.error(`节点抓取失败: ${msg}`);
		} finally {
			this.capturing = false;
			if (!this.disposed) {
				this.btnCapture.disabled = false;
			}
		}
	}

	private canvasPointToImage(clientX: number, clientY: number): { x: number; y: number } | undefined {
		if (!this.image || this.drawScale <= 0) { return undefined; }
		const rect = this.canvas.getBoundingClientRect();
		const cx = clientX - rect.left;
		const cy = clientY - rect.top;
		const ix = (cx - this.drawX) / this.drawScale;
		const iy = (cy - this.drawY) / this.drawScale;
		if (ix < 0 || iy < 0 || ix > this.image.naturalWidth || iy > this.image.naturalHeight) {
			return undefined;
		}
		return { x: ix, y: iy };
	}

	private hitTestNode(ix: number, iy: number): IndexedNode | null {
		const clickableOnly = this.clickableOnlyCheck.checked;
		let best: IndexedNode | null = null;
		let bestArea = Infinity;
		for (const item of this.allNodes) {
			const n = item.node;
			if (clickableOnly && !n.clickable) { continue; }
			const b = n.bounds;
			if (b.right <= b.left || b.bottom <= b.top) { continue; }
			if (ix >= b.left && ix <= b.right && iy >= b.top && iy <= b.bottom) {
				const area = (b.right - b.left) * (b.bottom - b.top);
				if (area < bestArea || (area === bestArea && item.depth > (best?.depth ?? -1))) {
					bestArea = area;
					best = item;
				}
			}
		}
		return best;
	}

	private onCanvasMouseMove(e: MouseEvent): void {
		this.pendingMouseClient = { x: e.clientX, y: e.clientY };
		if (!this.mouseMoveRaf.value) {
			this.mouseMoveRaf.value = scheduleAtNextAnimationFrame(getWindow(this.canvas), () => {
				this.mouseMoveRaf.clear();
				const pos = this.pendingMouseClient;
				this.pendingMouseClient = undefined;
				if (!pos || this.disposed) { return; }
				const pt = this.canvasPointToImage(pos.x, pos.y);
				const hit = pt ? this.hitTestNode(pt.x, pt.y) : null;
				const nextId = hit ? hit.id : null;
				if (nextId !== this.hoveredId) {
					this.hoveredId = nextId;
					this.drawCanvas();
				}
			});
		}
	}

	private onCanvasClick(e: MouseEvent): void {
		const pt = this.canvasPointToImage(e.clientX, e.clientY);
		const hit = pt ? this.hitTestNode(pt.x, pt.y) : null;
		if (hit) {
			this.selectNode(hit.id, true);
		}
	}

	private selectNode(id: number, scrollIntoView: boolean): void {
		this.selectedId = id;
		let cur = this.nodeById.get(id);
		while (cur && cur.parentId !== null) {
			this.expandedIds.add(cur.parentId);
			cur = this.nodeById.get(cur.parentId);
		}
		this.renderTree(scrollIntoView);
		this.renderDetails();
		this.renderCode();
		this.drawCanvas();
	}

	private matchesFilter(node: UiNodeInfo, query: string, clickableOnly: boolean): boolean {
		if (clickableOnly && !node.clickable) { return false; }
		if (!query) { return true; }
		return node.text.toLowerCase().includes(query)
			|| node.resourceId.toLowerCase().includes(query)
			|| node.contentDesc.toLowerCase().includes(query)
			|| node.className.toLowerCase().includes(query);
	}

	private renderTree(scrollSelected: boolean): void {
		this.filterDebounce.cancel();
		this.treeDisposables.clear();
		clearNode(this.treeEl);
		this.rowById.clear();
		if (!this.rootIndexed) {
			append(this.treeEl, $('.al2-ni-empty')).textContent = '暂无控件树数据';
			return;
		}
		const query = this.searchInput.value.trim().toLowerCase();
		const clickableOnly = this.clickableOnlyCheck.checked;
		const filtering = Boolean(query) || clickableOnly;

		const renderItem = (item: IndexedNode, indent: number): void => {
			const n = item.node;
			const row = append(this.treeEl, $('.al2-ni-row' + (item.id === this.selectedId ? '.selected' : '')));
			row.style.paddingLeft = `${4 + indent * 14}px`;
			const hasChildren = !filtering && item.children.length > 0;
			const isOpen = this.expandedIds.has(item.id);
			const twisty = append(row, $(`span.codicon.codicon-${hasChildren ? (isOpen ? 'chevron-down' : 'chevron-right') : 'blank'}`));
			if (hasChildren) {
				this.treeDisposables.add(addDisposableListener(twisty, 'click', (e: MouseEvent) => {
					e.stopPropagation();
					if (this.expandedIds.has(item.id)) { this.expandedIds.delete(item.id); }
					else { this.expandedIds.add(item.id); }
					this.renderTree(false);
				}));
			}
			append(row, $('span.al2-ni-cls')).textContent = shortClass(n.className);
			if (n.text) {
				const t = append(row, $('span.al2-ni-txt'));
				t.textContent = ` "${n.text.length > 24 ? `${n.text.slice(0, 24)}…` : n.text}"`;
			}
			if (n.resourceId) {
				const shortId = n.resourceId.includes(':id/') ? n.resourceId.split(':id/')[1] : n.resourceId;
				append(row, $('span.al2-ni-id')).textContent = ` #${shortId}`;
			}
			if (n.clickable) {
				append(row, $('span.al2-ni-tag')).textContent = 'click';
			}
			this.treeDisposables.add(addDisposableListener(row, 'click', () => this.selectNode(item.id, false)));
			this.treeDisposables.add(addDisposableListener(row, 'mouseenter', () => {
				if (this.hoveredId !== item.id) {
					this.hoveredId = item.id;
					this.drawCanvas();
				}
			}));
			this.rowById.set(item.id, row);

			if (hasChildren && isOpen) {
				for (const c of item.children) {
					renderItem(c, indent + 1);
				}
			}
		};

		if (filtering) {
			const matched = this.allNodes.filter(item => this.matchesFilter(item.node, query, clickableOnly));
			if (matched.length === 0) {
				append(this.treeEl, $('.al2-ni-empty')).textContent = '没有匹配的节点';
				return;
			}
			for (const item of matched) {
				renderItem(item, 0);
			}
		} else {
			renderItem(this.rootIndexed, 0);
		}

		if (scrollSelected && this.selectedId !== null) {
			this.rowById.get(this.selectedId)?.scrollIntoView({ block: 'nearest' });
		}
	}

	private renderDetails(): void {
		this.detailsDisposables.clear();
		clearNode(this.attrsEl);
		const item = this.selectedId !== null ? this.nodeById.get(this.selectedId) : undefined;
		if (!item) {
			append(this.attrsEl, $('.al2-ni-empty')).textContent = '点击画布或控件树中的节点查看属性';
			return;
		}
		const n = item.node;
		const b = n.bounds;
		const w = Math.max(0, b.right - b.left);
		const h = Math.max(0, b.bottom - b.top);
		const cx = Math.floor((b.left + b.right) / 2);
		const cy = Math.floor((b.top + b.bottom) / 2);
		const rows: Array<[string, string]> = [
			['text', n.text],
			['content-desc', n.contentDesc],
			['resource-id', n.resourceId],
			['class', n.className],
			['package', n.packageName],
			['bounds', `[${b.left},${b.top}][${b.right},${b.bottom}] (${w}×${h}, 中心 ${cx},${cy})`],
			['index', String(n.index)],
			['clickable', String(n.clickable)],
			['enabled', String(n.enabled)],
			['checked', String(n.checked)],
			['scrollable', String(n.scrollable)],
			['focusable', String(n.focusable)],
		];
		for (const [k, v] of rows) {
			const r = append(this.attrsEl, $('.al2-ni-attr-row'));
			append(r, $('span.al2-ni-attr-k')).textContent = k;
			const valEl = append(r, $('span.al2-ni-attr-v', { title: v || '(空)' }));
			valEl.textContent = v || '—';
			if (v) {
				this.detailsDisposables.add(addDisposableListener(valEl, 'click', () => {
					this.clipboardService.writeText(v).then(() => {
						this.notificationService.status(`已复制 ${k}`, { hideAfter: 1500 });
					}, err => this.notificationService.error(`复制属性失败: ${errorMessage(err)}`));
				}));
			}
		}
	}

	private renderCode(): void {
		const item = this.selectedId !== null ? this.nodeById.get(this.selectedId) : undefined;
		if (!item) {
			this.codePre.textContent = '';
			this.btnCopy.disabled = true;
			this.btnInsert.disabled = true;
			return;
		}
		this.codePre.textContent = buildLuaSnippet(item.node, this.selectorOnlyCheck.checked);
		this.btnCopy.disabled = false;
		this.btnInsert.disabled = false;
	}

	private drawCanvas(): void {
		if (!this.stageEl || !this.canvas) { return; }
		const rect = this.stageEl.getBoundingClientRect();
		const cssW = Math.max(1, Math.floor(rect.width));
		const cssH = Math.max(1, Math.floor(rect.height));
		const dpr = this.window.devicePixelRatio || 1;
		if (this.canvas.width !== Math.floor(cssW * dpr) || this.canvas.height !== Math.floor(cssH * dpr)) {
			this.canvas.width = Math.floor(cssW * dpr);
			this.canvas.height = Math.floor(cssH * dpr);
		}
		this.canvas.style.width = `${cssW}px`;
		this.canvas.style.height = `${cssH}px`;

		const ctx = this.canvas.getContext('2d');
		if (!ctx) { return; }
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, cssW, cssH);

		if (!this.image || this.image.naturalWidth === 0 || this.image.naturalHeight === 0) {
			ctx.fillStyle = '#888';
			ctx.font = '13px sans-serif';
			ctx.textAlign = 'center';
			ctx.fillText('尚未抓取屏幕', cssW / 2, cssH / 2);
			return;
		}

		const pad = 12;
		const availW = Math.max(1, cssW - pad * 2);
		const availH = Math.max(1, cssH - pad * 2);
		this.drawScale = Math.min(availW / this.image.naturalWidth, availH / this.image.naturalHeight);
		const imgW = this.image.naturalWidth * this.drawScale;
		const imgH = this.image.naturalHeight * this.drawScale;
		this.drawX = (cssW - imgW) / 2;
		this.drawY = (cssH - imgH) / 2;

		ctx.drawImage(this.image, this.drawX, this.drawY, imgW, imgH);

		const clickableOnly = this.clickableOnlyCheck.checked;
		ctx.lineWidth = 1;
		for (const item of this.allNodes) {
			if (clickableOnly && !item.node.clickable) { continue; }
			const b = item.node.bounds;
			if (b.right <= b.left || b.bottom <= b.top) { continue; }
			const x = this.drawX + b.left * this.drawScale;
			const y = this.drawY + b.top * this.drawScale;
			const w = (b.right - b.left) * this.drawScale;
			const h = (b.bottom - b.top) * this.drawScale;
			ctx.strokeStyle = item.node.clickable ? 'rgba(78, 201, 176, 0.35)' : 'rgba(180, 180, 180, 0.16)';
			ctx.strokeRect(x, y, w, h);
		}

		const drawHighlight = (id: number | null, stroke: string, fill: string, lineWidth: number) => {
			if (id === null) { return; }
			const item = this.nodeById.get(id);
			if (!item) { return; }
			const b = item.node.bounds;
			const x = this.drawX + b.left * this.drawScale;
			const y = this.drawY + b.top * this.drawScale;
			const w = (b.right - b.left) * this.drawScale;
			const h = (b.bottom - b.top) * this.drawScale;
			ctx.fillStyle = fill;
			ctx.fillRect(x, y, w, h);
			ctx.strokeStyle = stroke;
			ctx.lineWidth = lineWidth;
			ctx.strokeRect(x, y, w, h);
		};

		if (this.hoveredId !== this.selectedId) {
			drawHighlight(this.hoveredId, '#38bdf8', 'rgba(56, 189, 248, 0.15)', 1.5);
		}
		drawHighlight(this.selectedId, '#f59e0b', 'rgba(245, 158, 11, 0.22)', 2.5);
	}

	private applyRequest(req: INodeInspectorOpenRequest): void {
		if (req.deviceId) {
			this.syncDevices(req.deviceId);
		}
		if (req.captureNow) {
			void this.captureNow();
		}
	}

	override async setInput(input: EditorInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		if (input instanceof NodeInspectorEditorInput && input.pendingRequest) {
			const req = input.pendingRequest;
			input.pendingRequest = undefined;
			this.applyRequest(req);
		}
	}

	override layout(_dimension: Dimension): void {
		this.drawCanvas();
	}

	override focus(): void {
		this.shell?.focus();
	}

	override dispose(): void {
		this.disposed = true;
		this.pendingMouseClient = undefined;
		super.dispose();
	}
}
