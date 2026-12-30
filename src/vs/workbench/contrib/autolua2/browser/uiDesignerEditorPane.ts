/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/autoLua2.css';
import { $, Dimension, addDisposableListener, append, clearNode } from '../../../../base/browser/dom.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { DisposableStore, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { AutoLuaProject } from '../../../../platform/autolua2/common/autolua2TypesModel.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { ILifecycleService } from '../../../services/lifecycle/common/lifecycle.js';
import { IAutoLua2WorkbenchService, joinFsPath } from './autoLua2Service.js';
import { createAl2Button, errorMessage, fillSelectOptions } from './autoLua2DomHelpers.js';
import { IUiDesignerOpenRequest, UiDesignerEditorInput } from './uiDesignerEditorInput.js';

interface UiOption {
	label: string;
	value: string;
}

interface UiItem {
	type?: string;
	key?: string;
	label?: string;
	title?: string;
	text?: string;
	desc?: string;
	description?: string;
	tone?: string;
	placeholder?: string;
	multiline?: boolean;
	min?: number;
	max?: number;
	step?: number;
	unit?: string;
	horizontal?: boolean;
	options?: Array<string | number | { label?: string; value?: string }>;
	default?: unknown;
}

interface UiPage {
	title?: string;
	items?: UiItem[];
}

interface UiSchema {
	title?: string;
	description?: string;
	presetsEnabled?: boolean;
	pages?: UiPage[];
	items?: UiItem[];
}

const DEFAULT_TEMPLATE: UiSchema = {
	title: '脚本配置',
	description: '声明式 JSON 表单，与 res/config.json 双向同步（支持预设切换）。',
	presetsEnabled: true,
	pages: [
		{
			title: '基础',
			items: [
				{ type: 'section', label: '运行选项' },
				{ type: 'switch', key: 'enabled', label: '启用自动循环', desc: '关闭后仅执行一次任务', default: true },
				{ type: 'slider', key: 'intervalMs', label: '检测间隔', min: 100, max: 3000, step: 100, unit: 'ms', default: 500 },
				{
					type: 'select',
					key: 'mode',
					label: '运行模式',
					default: 'normal',
					options: [
						{ label: '标准模式', value: 'normal' },
						{ label: '快速模式', value: 'fast' },
						{ label: '省电模式', value: 'eco' },
					],
				},
				{ type: 'input', key: 'remark', label: '备注标签', placeholder: '可选，写入日志前缀', default: '' },
			],
		},
		{
			title: '高级',
			items: [
				{ type: 'number', key: 'maxRetry', label: '最大重试次数', min: 0, max: 20, step: 1, default: 3 },
				{
					type: 'radio',
					key: 'onFinish',
					label: '完成后动作',
					horizontal: true,
					default: 'stop',
					options: [
						{ label: '停止', value: 'stop' },
						{ label: '回家', value: 'home' },
					],
				},
				{
					type: 'checkbox_group',
					key: 'tasks',
					label: '启用子任务',
					default: ['sign'],
					options: [
						{ label: '每日签到', value: 'sign' },
						{ label: '领取邮件', value: 'mail' },
						{ label: '清理背包', value: 'bag' },
					],
				},
				{ type: 'divider' },
				{ type: 'text', tone: 'info', text: '提示：修改后在手机端打开配置首页会自动读取 res/config.json。' },
			],
		},
	],
};

function parseOptions(raw: UiItem['options']): UiOption[] {
	if (!Array.isArray(raw)) { return []; }
	const out: UiOption[] = [];
	for (const entry of raw) {
		if (entry && typeof entry === 'object') {
			const v = String(entry.value ?? entry.label ?? '');
			const l = String(entry.label ?? v);
			out.push({ label: l, value: v });
		} else if (entry !== null && entry !== undefined) {
			const s = String(entry);
			out.push({ label: s, value: s });
		}
	}
	return out;
}

function cloneJson<T>(v: T): T {
	try {
		return JSON.parse(JSON.stringify(v)) as T;
	} catch {
		return v;
	}
}

function formatSliderVal(v: number, isInt: boolean, unit: string): string {
	const numStr = isInt ? String(Math.round(v)) : v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
	return unit ? `${numStr} ${unit}` : numStr;
}

const TONE_COLOR: Record<string, string> = {
	warn: '#FBBF24',
	warning: '#FBBF24',
	error: '#F87171',
	danger: '#F87171',
	info: '#38BDF8',
	accent: '#38BDF8',
	ok: '#4ADE80',
	success: '#4ADE80',
};

export class UiDesignerEditorPane extends EditorPane {

	static readonly ID = 'workbench.editors.autolua2.uiDesignerPane';

	private shell: HTMLElement | undefined;
	private projectSelect!: HTMLSelectElement;
	private pathBadge!: HTMLSpanElement;
	private dirtyBadge!: HTMLSpanElement;
	private editorArea!: HTMLTextAreaElement;
	private errorBanner!: HTMLElement;
	private phoneTitle!: HTMLSpanElement;
	private phoneBody!: HTMLElement;
	private configPre!: HTMLPreElement;

	private currentProject: AutoLuaProject | undefined;
	private currentRelPath = 'ui/ui.json';
	private currentFilePath = '';
	private dirty = false;
	private activePageIdx = 0;
	private previewConfig: Record<string, unknown> = {};
	private presetNames: string[] = [];
	private selectedPreset = '';
	private renderTimer: number | undefined;
	/** Bumped on every loadProject call; async results of older loads are dropped. */
	private loadGen = 0;
	private disposed = false;
	private boundInput: UiDesignerEditorInput | undefined;
	private readonly boundInputListener = this._register(new MutableDisposable());
	private readonly previewDisposables = this._register(new DisposableStore());

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IAutoLua2WorkbenchService private readonly service: IAutoLua2WorkbenchService,
		@INotificationService private readonly notificationService: INotificationService,
		@IQuickInputService private readonly quickInputService: IQuickInputService,
		@IDialogService private readonly dialogService: IDialogService,
		@ILifecycleService lifecycleService: ILifecycleService,
	) {
		super(UiDesignerEditorPane.ID, group, telemetryService, themeService, storageService);
		// Window close / reload: give the user a chance to save unsaved ui.json edits.
		this._register(lifecycleService.onBeforeShutdown(e => {
			if (this.dirty) {
				e.veto(this.confirmDiscardIfDirty().then(proceed => !proceed), 'autolua2.uiDesigner.unsaved');
			}
		}));
	}

	protected override createEditor(parent: HTMLElement): void {
		this.shell = append(parent, $('.al2-uid-shell', { tabindex: '-1' }));

		// Header toolbar
		const header = append(this.shell, $('.al2-uid-header'));
		const leftHdr = append(header, $('.al2-row'));
		append(leftHdr, $('span.codicon.codicon-layout'));
		append(leftHdr, $('span.al2-uid-title')).textContent = '声明式 UI 预览';
		this.projectSelect = append(leftHdr, $('select.al2-inp.al2-uid-proj-sel')) as HTMLSelectElement;
		this._register(addDisposableListener(this.projectSelect, 'change', () => {
			const proj = this.service.getProjects().find(p => p.rootPath === this.projectSelect.value);
			if (proj) {
				void this.loadProject(proj, { confirmIfDirty: true });
			}
		}));
		this.pathBadge = append(leftHdr, $('span.al2-uid-path.al2-mono')) as HTMLSpanElement;
		this.pathBadge.textContent = '-';
		this.dirtyBadge = append(leftHdr, $('span.al2-uid-dirty.hidden')) as HTMLSpanElement;
		this.dirtyBadge.textContent = '未保存';

		const rightHdr = append(header, $('.al2-row'));
		this.mkBtn(rightHdr, '默认模板', () => void this.insertDefaultTemplate());
		this.mkBtn(rightHdr, '格式化', () => this.formatJson());
		this.mkBtn(rightHdr, '设为 uiEntry', () => void this.setAsUiEntry());
		this.mkBtn(rightHdr, '刷新', () => {
			if (this.currentProject) { void this.loadProject(this.currentProject, { confirmIfDirty: true }); }
		});
		this.mkBtn(rightHdr, '保存', () => void this.saveSchema(), '.primary');

		// Main split body
		const body = append(this.shell, $('.al2-uid-body'));

		// Left: palette + JSON textarea
		const leftPane = append(body, $('.al2-uid-editor-pane'));
		const palette = append(leftPane, $('.al2-uid-palette'));
		const palLbl = append(palette, $('span.al2-muted'));
		palLbl.textContent = '插入组件:';
		const chips: Array<[string, () => void]> = [
			['分组', () => this.insertSnippet({ type: 'section', label: '新分组' })],
			['开关', () => this.insertSnippet({ type: 'switch', key: this.nextKey('flag'), label: '开关选项', default: false })],
			['文本', () => this.insertSnippet({ type: 'input', key: this.nextKey('text'), label: '文本输入', placeholder: '请输入...', default: '' })],
			['数字', () => this.insertSnippet({ type: 'number', key: this.nextKey('num'), label: '数字参数', min: 0, max: 100, step: 1, default: 10 })],
			['滑块', () => this.insertSnippet({ type: 'slider', key: this.nextKey('val'), label: '滑块参数', min: 0, max: 100, step: 5, unit: '%', default: 50 })],
			['下拉', () => this.insertSnippet({ type: 'select', key: this.nextKey('opt'), label: '下拉选择', default: 'a', options: [{ label: '选项 A', value: 'a' }, { label: '选项 B', value: 'b' }] })],
			['单选', () => this.insertSnippet({ type: 'radio', key: this.nextKey('choice'), label: '单选组', horizontal: true, default: '1', options: [{ label: '一', value: '1' }, { label: '二', value: '2' }] })],
			['多选', () => this.insertSnippet({ type: 'checkbox_group', key: this.nextKey('checks'), label: '多选组', default: [], options: [{ label: '项 1', value: 'i1' }, { label: '项 2', value: 'i2' }] })],
			['说明', () => this.insertSnippet({ type: 'text', tone: 'muted', text: '这是一段提示说明。' })],
			['分隔线', () => this.insertSnippet({ type: 'divider' })],
			['分页', () => this.insertPage()],
		];
		for (const [label, fn] of chips) {
			createAl2Button(palette, this._store, label, fn, { cls: '.xs' });
		}

		this.errorBanner = append(leftPane, $('.al2-uid-error.hidden'));
		this.editorArea = append(leftPane, $('textarea.al2-uid-textarea.al2-mono', { spellcheck: 'false', placeholder: '在此编写 ui.json，或点击上方「默认模板」生成示例...' })) as HTMLTextAreaElement;
		this._register(addDisposableListener(this.editorArea, 'input', () => {
			this.setDirty(true);
			this.schedulePreviewRender();
		}));
		this._register(addDisposableListener(this.editorArea, 'keydown', (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.code === 'KeyS') {
				// Handle locally and stop the workbench save keybinding from saving a second time.
				e.preventDefault();
				e.stopPropagation();
				void this.saveSchema();
			}
		}));

		// Right: simulated phone preview + config preview
		const rightPane = append(body, $('.al2-uid-preview-pane'));
		const phoneWrap = append(rightPane, $('.al2-uid-phone-wrap'));
		const phone = append(phoneWrap, $('.al2-uid-phone'));
		const phoneBar = append(phone, $('.al2-uid-phone-bar'));
		this.phoneTitle = append(phoneBar, $('span')) as HTMLSpanElement;
		this.phoneTitle.textContent = '配置预览';
		append(phoneBar, $('span.al2-uid-phone-tag')).textContent = 'Android Native';
		this.phoneBody = append(phone, $('.al2-uid-phone-body'));

		const cfgCard = append(rightPane, $('.al2-uid-cfg-panel'));
		const cfgHdr = append(cfgCard, $('.al2-row.between'));
		append(cfgHdr, $('strong')).textContent = 'res/config.json 实时值';
		this.mkBtn(cfgHdr, '保存到 res/config.json', () => void this.saveConfigJson());
		this.configPre = append(cfgCard, $('pre.al2-uid-cfg-pre.al2-mono')) as HTMLPreElement;
		this.configPre.textContent = '{}';

		this._register(this.service.onDidUiDesignerRequest(req => void this.applyRequest(req)));
		this._register(this.service.onDidChangeProjects(() => this.syncProjects(false)));
		this.syncProjects(true);
	}

	private mkBtn(parent: HTMLElement, label: string, onClick: () => void, extra = ''): HTMLButtonElement {
		return createAl2Button(parent, this._store, label, onClick, { cls: `.xs${extra}` });
	}

	private setDirty(v: boolean): void {
		this.dirty = v;
		this.dirtyBadge.classList.toggle('hidden', !v);
		this.boundInput?.setDirty(v);
	}

	/**
	 * When there are unsaved edits, asks Save / Don't Save / Cancel.
	 * Resolves `true` if the caller may proceed (saved successfully or user chose to discard).
	 */
	private async confirmDiscardIfDirty(): Promise<boolean> {
		if (!this.dirty) {
			return true;
		}
		const { result } = await this.dialogService.prompt<'save' | 'discard'>({
			type: 'warning',
			message: `${this.currentRelPath} 有未保存的修改，是否保存？`,
			detail: '如果不保存，你的修改将会丢失。',
			buttons: [
				{ label: '保存', run: () => 'save' },
				{ label: '不保存', run: () => 'discard' },
			],
			cancelButton: true,
		});
		if (result === 'save') {
			return this.saveSchema();
		}
		return result === 'discard';
	}

	private syncProjects(loadIfEmpty: boolean): void {
		const projects = this.service.getProjects();
		const target = this.currentProject
			? projects.find(p => p.rootPath.toLowerCase() === this.currentProject!.rootPath.toLowerCase())
			: this.service.getActiveProject() ?? projects[0];
		fillSelectOptions(this.projectSelect, projects.map(p => ({ value: p.rootPath, label: `${p.name} (v${p.version})` })), target?.rootPath, '无 AutoLua2 项目');
		if (target) {
			if (loadIfEmpty || !this.currentProject) {
				void this.loadProject(target, { keepDirtyEditsOfSameProject: true });
			}
		}
	}

	private async resolveUiJsonPath(proj: AutoLuaProject): Promise<{ rel: string; full: string }> {
		const uiEntry = (proj.packageJson.uiEntry ?? '').trim().replace(/\\/g, '/');
		if (uiEntry.toLowerCase().endsWith('.json')) {
			return { rel: uiEntry, full: joinFsPath(proj.rootPath, uiEntry) };
		}
		const nested = joinFsPath(proj.rootPath, 'ui', 'ui.json');
		if (await this.service.backend.fileExists(nested)) {
			return { rel: 'ui/ui.json', full: nested };
		}
		const rootFile = joinFsPath(proj.rootPath, 'ui.json');
		if (await this.service.backend.fileExists(rootFile)) {
			return { rel: 'ui.json', full: rootFile };
		}
		return { rel: 'ui/ui.json', full: nested };
	}

	/**
	 * Loads ui.json + res/config.json + presets of `proj`. Results are applied atomically and only if this is
	 * still the latest load and the pane is alive.
	 * - `confirmIfDirty`: ask Save / Don't Save / Cancel before discarding unsaved edits.
	 * - `keepDirtyEditsOfSameProject`: if there are unsaved edits for the same project, keep them (no reload);
	 *   for a different project fall back to `confirmIfDirty`.
	 */
	private async loadProject(proj: AutoLuaProject, opts?: { confirmIfDirty?: boolean; keepDirtyEditsOfSameProject?: boolean }): Promise<void> {
		const sameProject = this.currentProject?.rootPath.toLowerCase() === proj.rootPath.toLowerCase();
		if (this.dirty) {
			if (opts?.keepDirtyEditsOfSameProject && sameProject) {
				this.projectSelect.value = proj.rootPath;
				return;
			}
			if (opts?.confirmIfDirty || opts?.keepDirtyEditsOfSameProject) {
				const gen = this.loadGen;
				const proceed = await this.confirmDiscardIfDirty();
				if (this.disposed || gen !== this.loadGen) { return; }
				if (!proceed) {
					// Cancelled: restore the selector to the project that is actually loaded.
					this.projectSelect.value = this.currentProject?.rootPath ?? '';
					return;
				}
			}
		}

		const gen = ++this.loadGen;
		this.projectSelect.value = proj.rootPath;
		try {
			const { rel, full } = await this.resolveUiJsonPath(proj);
			if (this.disposed || gen !== this.loadGen) { return; }

			let raw = '';
			let isNew = false;
			if (await this.service.backend.fileExists(full)) {
				try {
					raw = await this.service.backend.readTextFile(full);
				} catch (err) {
					if (gen === this.loadGen) {
						this.notificationService.error(`读取 ${rel} 失败: ${errorMessage(err)}`);
					}
				}
			} else {
				raw = `${JSON.stringify(DEFAULT_TEMPLATE, null, 2)}\n`;
				isNew = true;
			}
			if (this.disposed || gen !== this.loadGen) { return; }

			// Load res/config.json
			let config: Record<string, unknown> = {};
			const cfgPath = joinFsPath(proj.rootPath, 'res', 'config.json');
			try {
				if (await this.service.backend.fileExists(cfgPath)) {
					const parsed = JSON.parse(await this.service.backend.readTextFile(cfgPath));
					if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
						config = parsed as Record<string, unknown>;
					}
				}
			} catch {
				// Ignore malformed / unreadable config during preview load
			}
			const presets = await this.readPresetNames(proj.rootPath);
			if (this.disposed || gen !== this.loadGen) { return; }

			// Apply everything at once so project, path, content and config always belong together.
			this.currentProject = proj;
			this.currentRelPath = rel;
			this.currentFilePath = full;
			this.pathBadge.textContent = isNew ? `${rel} (新建未保存)` : rel;
			this.activePageIdx = 0;
			this.selectedPreset = '';
			this.editorArea.value = raw;
			this.previewConfig = config;
			this.presetNames = presets;
			this.setDirty(false);
			this.renderPreview();
		} catch (err) {
			if (this.disposed || gen !== this.loadGen) { return; }
			this.projectSelect.value = this.currentProject?.rootPath ?? '';
			this.notificationService.error(`加载项目 ${proj.name} 的 UI 配置失败: ${errorMessage(err)}`);
		}
	}

	private async readPresetNames(rootPath: string): Promise<string[]> {
		const dir = joinFsPath(rootPath, 'res', 'presets');
		try {
			const entries = await this.service.backend.readDirectory(dir);
			return entries
				.filter(e => !e.isDir && e.name.toLowerCase().endsWith('.json'))
				.map(e => e.name.slice(0, -5))
				.sort();
		} catch {
			return []; // Directory may not exist yet
		}
	}

	private async loadPresetList(): Promise<void> {
		const project = this.currentProject;
		if (!project) {
			this.presetNames = [];
			return;
		}
		const names = await this.readPresetNames(project.rootPath);
		if (this.currentProject === project) {
			this.presetNames = names;
		}
	}

	private parseSchema(): UiSchema | undefined {
		const raw = this.editorArea.value.trim();
		if (!raw) {
			this.showError('JSON 为空，可点击「默认模板」生成示例。');
			return undefined;
		}
		try {
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				this.showError('根节点必须是 JSON 对象（包含 pages 或 items）。');
				return undefined;
			}
			this.errorBanner.classList.add('hidden');
			return parsed as UiSchema;
		} catch (err) {
			this.showError(`JSON 解析错误: ${err instanceof Error ? err.message : String(err)}`);
			return undefined;
		}
	}

	private showError(msg: string): void {
		this.errorBanner.textContent = msg;
		this.errorBanner.classList.remove('hidden');
	}

	private nextKey(prefix: string): string {
		const raw = this.editorArea.value;
		let i = 1;
		while (raw.includes(`"${prefix}${i}"`)) { i++; }
		return `${prefix}${i}`;
	}

	private insertSnippet(item: UiItem): void {
		const schema = this.parseSchema() ?? { title: this.currentProject?.name ?? '配置', presetsEnabled: true, items: [] };
		if (Array.isArray(schema.pages) && schema.pages.length > 0) {
			const idx = Math.max(0, Math.min(schema.pages.length - 1, this.activePageIdx));
			if (!Array.isArray(schema.pages[idx].items)) { schema.pages[idx].items = []; }
			schema.pages[idx].items!.push(item);
		} else {
			if (!Array.isArray(schema.items)) { schema.items = []; }
			schema.items.push(item);
		}
		this.editorArea.value = `${JSON.stringify(schema, null, 2)}\n`;
		this.setDirty(true);
		this.renderPreview();
	}

	private insertPage(): void {
		const schema = this.parseSchema() ?? { title: this.currentProject?.name ?? '配置', presetsEnabled: true };
		if (!Array.isArray(schema.pages)) {
			const existing = Array.isArray(schema.items) ? schema.items : [];
			delete schema.items;
			schema.pages = [{ title: '基础', items: existing }];
		}
		schema.pages.push({ title: `页 ${schema.pages.length + 1}`, items: [{ type: 'section', label: '新分页' }] });
		this.activePageIdx = schema.pages.length - 1;
		this.editorArea.value = `${JSON.stringify(schema, null, 2)}\n`;
		this.setDirty(true);
		this.renderPreview();
	}

	private async insertDefaultTemplate(): Promise<void> {
		try {
			if (this.editorArea.value.trim().length > 0 && this.dirty) {
				const c = await this.dialogService.confirm({ message: '当前编辑器有未保存修改，确定替换为默认模板吗？', primaryButton: '替换' });
				if (!c.confirmed) { return; }
			}
			this.editorArea.value = `${JSON.stringify(DEFAULT_TEMPLATE, null, 2)}\n`;
			this.activePageIdx = 0;
			this.setDirty(true);
			this.renderPreview();
		} catch (err) {
			this.notificationService.error(`填充默认模板失败: ${errorMessage(err)}`);
		}
	}

	private formatJson(): void {
		const schema = this.parseSchema();
		if (!schema) { return; }
		this.editorArea.value = `${JSON.stringify(schema, null, 2)}\n`;
		this.setDirty(true);
	}

	private async saveSchema(): Promise<boolean> {
		const project = this.currentProject;
		const filePath = this.currentFilePath;
		const relPath = this.currentRelPath;
		if (!project || !filePath) {
			this.notificationService.warn('请先选择一个 AutoLua2 项目。');
			return false;
		}
		if (!this.parseSchema()) {
			this.notificationService.error('JSON 存在语法错误，请修正后再保存。');
			return false;
		}
		const content = this.editorArea.value;
		try {
			await this.service.backend.writeTextFile(filePath, content);
		} catch (err) {
			this.notificationService.error(`保存 ${relPath} 失败: ${errorMessage(err)}`);
			return false;
		}
		if (this.currentFilePath === filePath) {
			this.pathBadge.textContent = relPath;
			// Only clear dirty if nothing was typed while the write was in flight.
			if (this.editorArea.value === content) {
				this.setDirty(false);
			}
		}
		this.notificationService.status(`已保存 ${relPath}`, { hideAfter: 2500 });
		return true;
	}

	private async setAsUiEntry(): Promise<void> {
		const project = this.currentProject;
		if (!project) { return; }
		try {
			if (this.dirty || !(await this.service.backend.fileExists(this.currentFilePath))) {
				if (!(await this.saveSchema())) {
					return;
				}
			}
			const relPath = this.currentRelPath;
			const nextPkg = { ...project.packageJson, uiEntry: relPath };
			await this.service.backend.updatePackageJson(project.rootPath, nextPkg);
			await this.service.refreshProjects();
			this.notificationService.info(`已将 package.json 的 uiEntry 设为 ${relPath}`);
		} catch (err) {
			this.notificationService.error(`设置 uiEntry 失败: ${errorMessage(err)}`);
		}
	}

	private async saveConfigJson(): Promise<void> {
		if (!this.currentProject) { return; }
		const cfgPath = joinFsPath(this.currentProject.rootPath, 'res', 'config.json');
		try {
			await this.service.backend.writeTextFile(cfgPath, `${JSON.stringify(this.previewConfig, null, 2)}\n`);
			this.notificationService.status('已写入 res/config.json', { hideAfter: 2500 });
		} catch (err) {
			this.notificationService.error(`写入 res/config.json 失败: ${errorMessage(err)}`);
		}
	}

	private schedulePreviewRender(): void {
		if (this.renderTimer !== undefined) {
			this.window.clearTimeout(this.renderTimer);
		}
		this.renderTimer = this.window.setTimeout(() => {
			this.renderTimer = undefined;
			this.renderPreview();
		}, 120);
	}

	private updateConfigPre(): void {
		this.configPre.textContent = JSON.stringify(this.previewConfig, null, 2);
	}

	private renderPreview(): void {
		this.previewDisposables.clear();
		clearNode(this.phoneBody);
		const schema = this.parseSchema();
		if (!schema) {
			const empty = append(this.phoneBody, $('.al2-uid-p-empty'));
			empty.textContent = '修正左侧 JSON 语法后实时显示预览。';
			return;
		}
		this.phoneTitle.textContent = schema.title?.trim() || this.currentProject?.name || '配置预览';

		const desc = (schema.description ?? '').trim();
		if (desc) {
			append(this.phoneBody, $('.al2-uid-p-desc')).textContent = desc;
		}

		// Collect pages
		const pages: Array<{ title: string; items: UiItem[] }> = Array.isArray(schema.pages) && schema.pages.length > 0
			? schema.pages.map((p, i) => ({
				title: (p?.title ?? '').trim() || `页 ${i + 1}`,
				items: Array.isArray(p?.items) ? p.items : [],
			}))
			: [{ title: schema.title?.trim() || '配置', items: Array.isArray(schema.items) ? schema.items : [] }];
		if (this.activePageIdx >= pages.length) { this.activePageIdx = 0; }

		// Collect default values & seed missing keys in previewConfig
		const defaults = new Map<string, unknown>();
		for (const pg of pages) {
			for (const item of pg.items) {
				if (!item || typeof item !== 'object') { continue; }
				const key = (item.key ?? '').trim();
				if (!key) { continue; }
				const type = (item.type ?? '').trim().toLowerCase();
				let defVal: unknown = item.default;
				if (defVal === undefined) {
					if (type === 'switch' || type === 'boolean') { defVal = false; }
					else if (type === 'number') { defVal = 0; }
					else if (type === 'slider' || type === 'seekbar') { defVal = typeof item.min === 'number' ? item.min : 0; }
					else if (type === 'checkbox_group') { defVal = []; }
					else if (type === 'select' || type === 'dropdown' || type === 'radio') { defVal = parseOptions(item.options)[0]?.value ?? ''; }
					else if (type === 'input' || type === 'text_input') { defVal = ''; }
				}
				if (defVal !== undefined) {
					defaults.set(key, defVal);
					if (!(key in this.previewConfig)) {
						this.previewConfig[key] = cloneJson(defVal);
					}
				}
			}
		}

		// Preset bar
		if (schema.presetsEnabled !== false) {
			const bar = append(this.phoneBody, $('.al2-uid-p-presets'));
			append(bar, $('span.al2-uid-p-plbl')).textContent = '预设';
			const sel = append(bar, $('select.al2-uid-p-psel')) as HTMLSelectElement;
			const defOpt = append(sel, $('option', { value: '' })) as HTMLOptionElement;
			defOpt.textContent = '默认当前';
			for (const name of this.presetNames) {
				const o = append(sel, $('option', { value: name })) as HTMLOptionElement;
				o.textContent = name;
			}
			sel.value = this.selectedPreset;
			this.previewDisposables.add(addDisposableListener(sel, 'change', () => {
				const name = sel.value;
				const project = this.currentProject;
				this.selectedPreset = name;
				if (!name || !project) { return; }
				const pf = joinFsPath(project.rootPath, 'res', 'presets', `${name}.json`);
				this.service.backend.readTextFile(pf).then(txt => {
					if (this.disposed || this.currentProject !== project || this.selectedPreset !== name) { return; }
					let loaded: unknown;
					try {
						loaded = JSON.parse(txt);
					} catch (err) {
						this.notificationService.error(`预设 ${name}.json 不是有效的 JSON: ${errorMessage(err)}`);
						return;
					}
					if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
						Object.assign(this.previewConfig, loaded as Record<string, unknown>);
						this.renderPreview();
					}
				}, err => {
					if (!this.disposed) {
						this.notificationService.error(`读取预设 ${name} 失败: ${errorMessage(err)}`);
					}
				});
			}));
			const bSave = append(bar, $('button.al2-uid-p-chip.primary')) as HTMLButtonElement;
			bSave.textContent = '另存';
			this.previewDisposables.add(addDisposableListener(bSave, 'click', () => void this.savePreset()));
			const bReset = append(bar, $('button.al2-uid-p-chip')) as HTMLButtonElement;
			bReset.textContent = '重置';
			this.previewDisposables.add(addDisposableListener(bReset, 'click', () => {
				for (const [k, v] of defaults) {
					this.previewConfig[k] = cloneJson(v);
				}
				this.selectedPreset = '';
				this.renderPreview();
			}));
		}

		// Tabs
		if (pages.length > 1) {
			const tabs = append(this.phoneBody, $('.al2-uid-p-tabs'));
			pages.forEach((pg, idx) => {
				const tab = append(tabs, $(`button.al2-uid-p-tab${idx === this.activePageIdx ? '.active' : ''}`)) as HTMLButtonElement;
				tab.textContent = pg.title;
				this.previewDisposables.add(addDisposableListener(tab, 'click', () => {
					this.activePageIdx = idx;
					this.renderPreview();
				}));
			});
		}

		// Scrollable items list
		const list = append(this.phoneBody, $('.al2-uid-p-list'));
		for (const item of pages[this.activePageIdx].items) {
			if (!item || typeof item !== 'object') { continue; }
			this.renderPhoneItem(list, item);
		}
		this.updateConfigPre();
	}

	private async savePreset(): Promise<void> {
		const project = this.currentProject;
		if (!project) { return; }
		try {
			const raw = await this.quickInputService.input({ prompt: '输入预设名称（将保存到 res/presets/<name>.json）', placeHolder: '日常' });
			const safe = (raw ?? '').trim().replace(/[\\/:*?"<>|]+/g, '_').trim();
			if (!safe) { return; }
			const pf = joinFsPath(project.rootPath, 'res', 'presets', `${safe}.json`);
			await this.service.backend.writeTextFile(pf, `${JSON.stringify(this.previewConfig, null, 2)}\n`);
			if (this.currentProject !== project) { return; }
			this.selectedPreset = safe;
			await this.loadPresetList();
			this.renderPreview();
			this.notificationService.status(`已保存预设: ${safe}`, { hideAfter: 2500 });
		} catch (err) {
			this.notificationService.error(`保存预设失败: ${errorMessage(err)}`);
		}
	}

	private addPhoneLabel(parent: HTMLElement, label: string, desc: string): void {
		if (label) { append(parent, $('.al2-uid-p-lbl')).textContent = label; }
		if (desc) { append(parent, $('.al2-uid-p-sub')).textContent = desc; }
	}

	private renderPhoneItem(list: HTMLElement, item: UiItem): void {
		const type = (item.type ?? '').trim().toLowerCase();
		const key = (item.key ?? '').trim();
		const label = (item.label ?? '').trim();
		const desc = (item.desc ?? item.description ?? '').trim();

		if (type === 'section') {
			append(list, $('.al2-uid-p-sec')).textContent = label || (item.title ?? '');
			return;
		}
		if (type === 'divider') {
			append(list, $('.al2-uid-p-div'));
			return;
		}
		if (type === 'text' || type === 'label') {
			const el = append(list, $('.al2-uid-p-note'));
			el.textContent = item.text ?? label;
			el.style.color = TONE_COLOR[item.tone ?? 'muted'] ?? '#94A3B8';
			return;
		}

		const card = append(list, $('.al2-uid-p-card'));
		if (type === 'switch' || type === 'boolean') {
			const row = append(card, $('.al2-uid-p-row'));
			const col = append(row, $('.al2-flex1'));
			this.addPhoneLabel(col, label || key, desc);
			const cb = append(row, $('input.al2-uid-p-switch', { type: 'checkbox' })) as HTMLInputElement;
			cb.checked = Boolean(this.previewConfig[key] ?? item.default ?? false);
			this.previewDisposables.add(addDisposableListener(cb, 'change', () => {
				if (key) { this.previewConfig[key] = cb.checked; this.updateConfigPre(); }
			}));
			return;
		}
		if (type === 'input' || type === 'text_input' || type === 'number') {
			const isNum = type === 'number';
			this.addPhoneLabel(card, label || key, desc);
			if (!isNum && item.multiline) {
				const ta = append(card, $('textarea.al2-uid-p-inp', { rows: '3', placeholder: item.placeholder ?? '' })) as HTMLTextAreaElement;
				ta.value = String(this.previewConfig[key] ?? item.default ?? '');
				this.previewDisposables.add(addDisposableListener(ta, 'input', () => {
					if (key) { this.previewConfig[key] = ta.value; this.updateConfigPre(); }
				}));
			} else {
				const inp = append(card, $('input.al2-uid-p-inp', {
					type: isNum ? 'number' : 'text',
					placeholder: item.placeholder ?? '',
				})) as HTMLInputElement;
				if (isNum) {
					if (typeof item.min === 'number') { inp.min = String(item.min); }
					if (typeof item.max === 'number') { inp.max = String(item.max); }
					if (typeof item.step === 'number') { inp.step = String(item.step); }
				}
				inp.value = String(this.previewConfig[key] ?? item.default ?? '');
				this.previewDisposables.add(addDisposableListener(inp, 'input', () => {
					if (!key) { return; }
					if (isNum) {
						const n = Number(inp.value);
						if (!Number.isFinite(n)) { return; }
						const lo = typeof item.min === 'number' ? item.min : -Infinity;
						const hi = typeof item.max === 'number' ? item.max : Infinity;
						this.previewConfig[key] = Math.max(lo, Math.min(hi, n));
					} else {
						this.previewConfig[key] = inp.value;
					}
					this.updateConfigPre();
				}));
			}
			return;
		}
		if (type === 'slider' || type === 'seekbar') {
			const minV = typeof item.min === 'number' ? item.min : 0;
			const maxV = Math.max(minV + 1e-6, typeof item.max === 'number' ? item.max : 100);
			const step = Math.max(0.01, typeof item.step === 'number' ? item.step : 1);
			const unit = item.unit ?? '';
			const isInt = Math.floor(step) === step && Math.floor(minV) === minV;
			const rawVal = Number(this.previewConfig[key] ?? item.default ?? minV);
			const init = Number.isFinite(rawVal) ? Math.max(minV, Math.min(maxV, rawVal)) : minV;

			const hdr = append(card, $('.al2-uid-p-row'));
			const col = append(hdr, $('.al2-flex1'));
			this.addPhoneLabel(col, label || key, desc);
			const valEl = append(hdr, $('span.al2-uid-p-val')) as HTMLSpanElement;
			valEl.textContent = formatSliderVal(init, isInt, unit);

			const range = append(card, $('input.al2-uid-p-range', {
				type: 'range',
				min: String(minV),
				max: String(maxV),
				step: String(step),
			})) as HTMLInputElement;
			range.value = String(init);
			this.previewDisposables.add(addDisposableListener(range, 'input', () => {
				const v = Math.max(minV, Math.min(maxV, Number(range.value)));
				valEl.textContent = formatSliderVal(v, isInt, unit);
				if (key) {
					this.previewConfig[key] = isInt ? Math.round(v) : v;
					this.updateConfigPre();
				}
			}));
			return;
		}
		if (type === 'select' || type === 'dropdown') {
			const opts = parseOptions(item.options);
			this.addPhoneLabel(card, label || key, desc);
			const sel = append(card, $('select.al2-uid-p-inp')) as HTMLSelectElement;
			for (const o of opts) {
				const el = append(sel, $('option', { value: o.value })) as HTMLOptionElement;
				el.textContent = o.label;
			}
			sel.value = String(this.previewConfig[key] ?? item.default ?? opts[0]?.value ?? '');
			this.previewDisposables.add(addDisposableListener(sel, 'change', () => {
				if (key) { this.previewConfig[key] = sel.value; this.updateConfigPre(); }
			}));
			return;
		}
		if (type === 'radio') {
			const opts = parseOptions(item.options);
			this.addPhoneLabel(card, label || key, desc);
			const horiz = item.horizontal ?? opts.length <= 3;
			const grp = append(card, $(`.al2-uid-p-group${horiz ? '.horiz' : ''}`));
			const groupName = `al2_uid_r_${key || Math.random().toString(36).slice(2)}`;
			const cur = String(this.previewConfig[key] ?? item.default ?? opts[0]?.value ?? '');
			for (const o of opts) {
				const lbl = append(grp, $('label.al2-uid-p-opt'));
				const rb = append(lbl, $('input', { type: 'radio', name: groupName, value: o.value })) as HTMLInputElement;
				rb.checked = o.value === cur;
				this.previewDisposables.add(addDisposableListener(rb, 'change', () => {
					if (rb.checked && key) { this.previewConfig[key] = o.value; this.updateConfigPre(); }
				}));
				append(lbl, $('span')).textContent = o.label;
			}
			return;
		}
		if (type === 'checkbox_group') {
			const opts = parseOptions(item.options);
			this.addPhoneLabel(card, label || key, desc);
			const grp = append(card, $('.al2-uid-p-group'));
			const curArr = Array.isArray(this.previewConfig[key])
				? (this.previewConfig[key] as unknown[]).map(String)
				: Array.isArray(item.default) ? (item.default as unknown[]).map(String) : [];
			const curSet = new Set(curArr);
			const boxes: Array<[HTMLInputElement, string]> = [];
			for (const o of opts) {
				const lbl = append(grp, $('label.al2-uid-p-opt'));
				const cb = append(lbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
				cb.checked = curSet.has(o.value);
				this.previewDisposables.add(addDisposableListener(cb, 'change', () => {
					if (key) {
						this.previewConfig[key] = boxes.filter(([b]) => b.checked).map(([, v]) => v);
						this.updateConfigPre();
					}
				}));
				append(lbl, $('span')).textContent = o.label;
				boxes.push([cb, o.value]);
			}
			return;
		}

		const unk = append(card, $('.al2-uid-p-sub'));
		unk.textContent = `未识别组件类型: ${type || '(空)'}`;
	}

	private async applyRequest(req: IUiDesignerOpenRequest): Promise<void> {
		if (req.projectRoot) {
			const found = this.service.getProjects().find(p => p.rootPath.toLowerCase() === req.projectRoot!.toLowerCase());
			if (found) {
				// Re-opening the designer must never silently drop unsaved edits.
				await this.loadProject(found, { keepDirtyEditsOfSameProject: true });
				return;
			}
		}
		this.syncProjects(true);
	}

	override async setInput(input: EditorInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		if (input instanceof UiDesignerEditorInput) {
			if (this.boundInput && this.boundInput !== input) {
				this.boundInput.setSaveDelegate(undefined);
			}
			this.boundInput = input;
			this.boundInputListener.value = input.onWillDispose(() => {
				if (this.boundInput === input) {
					this.boundInput = undefined;
				}
			});
			input.setSaveDelegate({
				save: () => this.saveSchema(),
				revert: async () => {
					// "Don't Save": drop edits; content is re-read from disk on the next load.
					this.setDirty(false);
					if (!this.disposed && this.currentProject) {
						await this.loadProject(this.currentProject);
					}
				},
			});
			input.setDirty(this.dirty);
			if (input.pendingRequest) {
				const req = input.pendingRequest;
				input.pendingRequest = undefined;
				await this.applyRequest(req);
			}
		}
	}

	override layout(_dimension: Dimension): void {
		// Handled by CSS flex layout.
	}

	override focus(): void {
		this.shell?.focus();
	}

	override dispose(): void {
		this.disposed = true;
		this.loadGen++;
		this.boundInput?.setSaveDelegate(undefined);
		this.boundInput = undefined;
		if (this.renderTimer !== undefined) {
			this.window.clearTimeout(this.renderTimer);
		}
		super.dispose();
	}
}
