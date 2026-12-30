/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/autoLua2.css';
import { $, Dimension, addDisposableListener, append, getWindow, scheduleAtNextAnimationFrame } from '../../../../base/browser/dom.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { MutableDisposable } from '../../../../base/common/lifecycle.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { ISecretStorageService } from '../../../../platform/secrets/common/secrets.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import {
	ANDROID_APP_ID_REGEX,
	IAutoLua2BuildEvent,
	IAutoLua2BuildSigning,
	IAutoLua2TemplateInfo,
	resolveProjectPackageId,
	tryResolveProjectPackageId,
} from '../../../../platform/autolua2/common/autolua2.js';
import {
	AutoLuaFloatConfig,
	AutoLuaPackageJson,
	AutoLuaProject,
	StandaloneLaunchMode,
} from '../../../../platform/autolua2/common/autolua2TypesModel.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IAutoLua2WorkbenchService, joinFsPath, toFileUri } from './autoLua2Service.js';
import { createAl2Button, errorMessage, fillSelectOptions } from './autoLua2DomHelpers.js';
import { BuildEditorInput, IBuildEditorOpenRequest } from './buildEditorInput.js';

const ALL_ABIS = ['arm64-v8a', 'armeabi-v7a', 'x86_64', 'x86'] as const;
const MAX_LOG_LINES = 2500;
/** Lines allowed above MAX_LOG_LINES before the log DOM is rebuilt (amortises trimming). */
const LOG_TRIM_SLACK = 500;

function inferImageMime(filePath: string): string {
	const lower = filePath.toLowerCase();
	if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) { return 'image/jpeg'; }
	if (lower.endsWith('.webp')) { return 'image/webp'; }
	return 'image/png';
}

function isAbsoluteFsPath(p: string): boolean {
	return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('/');
}

function toRelativeIfInside(rootPath: string, fullPath: string): string {
	const normRoot = rootPath.replace(/\\/g, '/').replace(/\/+$/, '');
	const normFull = fullPath.replace(/\\/g, '/');
	if (normFull.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
		return normFull.slice(normRoot.length + 1);
	}
	return fullPath;
}

export class BuildEditorPane extends EditorPane {

	static readonly ID = 'workbench.editors.autolua2.buildEditorPane';

	private shell: HTMLElement | undefined;
	private projectSelect!: HTMLSelectElement;
	private statusBadge!: HTMLSpanElement;
	private repoHint!: HTMLSpanElement;
	private appNameInput!: HTMLInputElement;
	private appIdInput!: HTMLInputElement;
	private appIdStatus!: HTMLSpanElement;
	private versionNameInput!: HTMLInputElement;
	private versionCodeInput!: HTMLInputElement;
	private descInput!: HTMLInputElement;

	private initEntryInput!: HTMLInputElement;
	private mainEntryInput!: HTMLInputElement;
	private uiEntryInput!: HTMLInputElement;
	private preloadEntryInput!: HTMLInputElement;
	private preserveInput!: HTMLInputElement;

	private iconInput!: HTMLInputElement;
	private iconPreview!: HTMLImageElement;
	private splashInput!: HTMLInputElement;
	private splashPreview!: HTMLImageElement;
	private floatIconInput!: HTMLInputElement;
	private floatIconPreview!: HTMLImageElement;

	private dockSideSelect!: HTMLSelectElement;
	private yRatioInput!: HTMLInputElement;
	private autoHideInput!: HTMLInputElement;
	private idleAlphaInput!: HTMLInputElement;
	private hudEnabledCheck!: HTMLInputElement;
	private volumeKeySelect!: HTMLSelectElement;

	private readonly abiChecks = new Map<string, HTMLInputElement>();
	private includeOcrCheck!: HTMLInputElement;
	private sizeBadge!: HTMLSpanElement;
	private launchModeSelect!: HTMLSelectElement;
	private buildTypeSelect!: HTMLSelectElement;
	private buildModeSelect!: HTMLSelectElement;
	private bytecodeCheck!: HTMLInputElement;
	private encryptCheck!: HTMLInputElement;
	private keystoreProfileInput!: HTMLInputElement;
	private keystorePathInput!: HTMLInputElement;
	private keystoreAliasInput!: HTMLInputElement;
	private keystorePassInput!: HTMLInputElement;
	private keyPassInput!: HTMLInputElement;
	private templateHint!: HTMLSpanElement;
	private offlineCheck!: HTMLInputElement;
	private autoInstallCheck!: HTMLInputElement;
	private autoLaunchCheck!: HTMLInputElement;

	private btnSave!: HTMLButtonElement;
	private btnBuild!: HTMLButtonElement;
	private btnCancel!: HTMLButtonElement;
	private btnReveal!: HTMLButtonElement;
	private btnInstall!: HTMLButtonElement;
	private logPre!: HTMLPreElement;

	private currentProject: AutoLuaProject | undefined;
	private availableTemplates: IAutoLua2TemplateInfo[] = [];
	private hasLuac = false;
	private building = false;
	private lastApkPath: string | undefined;
	private lastBuiltAppId: string | undefined;
	private logLines: string[] = [];
	private pendingLog: string[] = [];
	/** Number of log lines currently rendered in `logPre` (0 when empty). */
	private logRenderedLines = 0;
	/** True while `logPre` shows the placeholder text instead of log lines. */
	private logNeedsFullRender = true;
	private readonly logFlush = this._register(new MutableDisposable());
	/** Bumped on each project load / signing-profile change so stale async results are ignored. */
	private signingLoadGen = 0;
	private repoHintGen = 0;
	private readonly thumbGen = new WeakMap<HTMLImageElement, number>();

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IAutoLua2WorkbenchService private readonly service: IAutoLua2WorkbenchService,
		@IFileDialogService private readonly fileDialogService: IFileDialogService,
		@ICommandService private readonly commandService: ICommandService,
		@INotificationService private readonly notificationService: INotificationService,
		@IClipboardService private readonly clipboardService: IClipboardService,
		@ISecretStorageService private readonly secretStorageService: ISecretStorageService,
	) {
		super(BuildEditorPane.ID, group, telemetryService, themeService, storageService);
	}

	protected override createEditor(parent: HTMLElement): void {
		this.shell = append(parent, $('.al2-build-shell', { tabindex: '-1' }));

		// Top bar
		const header = append(this.shell, $('.al2-build-header'));
		const titleWrap = append(header, $('.al2-build-title-wrap'));
		append(titleWrap, $('span.codicon.codicon-package'));
		append(titleWrap, $('span.al2-build-title')).textContent = '独立 APK 打包';
		this.projectSelect = append(titleWrap, $('select.al2-inp.al2-build-proj-sel')) as HTMLSelectElement;
		this._register(addDisposableListener(this.projectSelect, 'change', () => {
			const proj = this.service.getProjects().find(p => p.rootPath === this.projectSelect.value);
			if (proj) {
				this.loadProjectIntoForm(proj);
			}
		}));
		const btnReload = append(titleWrap, $('button.al2-btn.icon', { title: '重新读取 package.json' })) as HTMLButtonElement;
		append(btnReload, $('span.codicon.codicon-refresh'));
		this._register(addDisposableListener(btnReload, 'click', () => {
			this.service.refreshProjects().then(() => {
				if (this.currentProject) {
					const fresh = this.service.getProjects().find(p => p.rootPath.toLowerCase() === this.currentProject!.rootPath.toLowerCase());
					if (fresh) { this.loadProjectIntoForm(fresh); }
				}
			}, err => this.notificationService.error(`刷新项目失败: ${errorMessage(err)}`));
		}));

		const metaWrap = append(header, $('.al2-build-meta-wrap'));
		this.repoHint = append(metaWrap, $('span.al2-build-hint'));
		this.statusBadge = append(metaWrap, $('span.al2-build-badge'));
		this.setStatus('就绪', 'idle');

		// Scrollable form grid
		const formScroll = append(this.shell, $('.al2-build-scroll'));
		const grid = append(formScroll, $('.al2-build-grid'));

		this.buildBasicCard(grid);
		this.buildEntriesCard(grid);
		this.buildBrandCard(grid);
		this.buildFloatCard(grid);
		this.buildOptionsCard(grid);

		// Action bar
		const actions = append(this.shell, $('.al2-build-actions'));
		this.btnSave = this.mkBtn(actions, '保存 package.json', 'save', () => void this.savePackageJson(true));
		this.btnBuild = this.mkBtn(actions, '开始构建 APK', 'play', () => void this.startBuild(), '.primary');
		this.btnCancel = this.mkBtn(actions, '取消构建', 'debug-stop', () => {
			this.service.backend.cancelGradleBuild().catch(err => this.notificationService.error(`取消构建失败: ${errorMessage(err)}`));
		}, '.danger');
		this.btnReveal = this.mkBtn(actions, '定位产物', 'folder-opened', () => this.revealApk());
		this.btnInstall = this.mkBtn(actions, '安装到设备', 'device-mobile', () => void this.installBuiltApk(false));
		const spacer = append(actions, $('span.al2-flex1'));
		void spacer;
		this.mkBtn(actions, '复制日志', 'copy', () => {
			this.clipboardService.writeText(this.logLines.join('\n')).then(() => {
				this.notificationService.status('已复制构建日志', { hideAfter: 2000 });
			}, err => this.notificationService.error(`复制日志失败: ${errorMessage(err)}`));
		});
		this.mkBtn(actions, '清空日志', 'clear-all', () => this.resetLog(''));

		// Log area
		const logWrap = append(this.shell, $('.al2-build-log-wrap'));
		this.logPre = append(logWrap, $('pre.al2-build-log')) as HTMLPreElement;
		this.resetLog('配置上方参数后点击「开始构建 APK」，构建输出将在此实时显示。');

		this._register(this.service.onDidChangeProjects(() => this.syncProjects(false)));
		this._register(this.service.onDidBuildEditorRequest(req => this.applyRequest(req)));
		this._register(this.service.backend.onDidBuildEvent(ev => this.handleBuildEvent(ev)));

		this.syncProjects(true);
		void this.refreshRepoHint();
		this.service.backend.isBuildRunning().then(running => {
			this.building = running;
			this.updateButtons();
			if (running) { this.setStatus('构建中...', 'running'); }
		}, () => { /* backend unavailable: keep idle state */ });
		this.updateButtons();
	}

	private mkBtn(parent: HTMLElement, label: string, icon: string, onClick: () => void, cls = ''): HTMLButtonElement {
		return createAl2Button(parent, this._store, label, onClick, { icon, cls });
	}

	private mkCard(parent: HTMLElement, title: string, extraCls = ''): HTMLElement {
		const card = append(parent, $('.al2-card.al2-build-card' + extraCls));
		append(card, $('.al2-build-card-title')).textContent = title;
		return card;
	}

	private mkField(parent: HTMLElement, label: string): HTMLElement {
		const field = append(parent, $('.al2-build-field'));
		append(field, $('label.al2-build-label')).textContent = label;
		return field;
	}

	private buildBasicCard(grid: HTMLElement): void {
		const card = this.mkCard(grid, '应用基础信息');
		this.appNameInput = append(this.mkField(card, '应用名称 (android.appName)'), $('input.al2-inp', { type: 'text', placeholder: '默认使用项目名' })) as HTMLInputElement;

		const idField = this.mkField(card, '包名 (android.applicationId)');
		const idRow = append(idField, $('.al2-row'));
		this.appIdInput = append(idRow, $('input.al2-inp.al2-flex1', { type: 'text', placeholder: 'com.example.myapp' })) as HTMLInputElement;
		this._register(addDisposableListener(this.appIdInput, 'input', () => this.validateAppIdUi()));
		const btnRand = append(idRow, $('button.al2-btn.xs', { title: '生成随机合规包名' })) as HTMLButtonElement;
		btnRand.textContent = '随机';
		this._register(addDisposableListener(btnRand, 'click', () => {
			const rand = Math.random().toString(36).replace(/[^a-z0-9]/g, '').slice(0, 6) || 'app123';
			this.appIdInput.value = `com.autolua.app_${rand}`;
			this.validateAppIdUi();
		}));
		this.appIdStatus = append(idField, $('span.al2-build-field-hint'));

		const verRow = append(card, $('.al2-build-two-col'));
		this.versionNameInput = append(this.mkField(verRow, '版本名 (version)'), $('input.al2-inp', { type: 'text', placeholder: '1.0.0' })) as HTMLInputElement;
		this.versionCodeInput = append(this.mkField(verRow, '版本号 (versionCode)'), $('input.al2-inp', { type: 'number', min: '1', step: '1', value: '1' })) as HTMLInputElement;

		this.descInput = append(this.mkField(card, '应用简介 (description)'), $('input.al2-inp', { type: 'text', placeholder: '显示在独立 App 关于页' })) as HTMLInputElement;
	}

	private buildEntriesCard(grid: HTMLElement): void {
		const card = this.mkCard(grid, '脚本入口与保留路径');
		const row1 = append(card, $('.al2-build-two-col'));
		this.initEntryInput = append(this.mkField(row1, '初始化脚本 (initEntry)'), $('input.al2-inp', { type: 'text', placeholder: 'src/init.lua（留空跳过）' })) as HTMLInputElement;
		this.mainEntryInput = append(this.mkField(row1, '主入口脚本 (mainEntry)'), $('input.al2-inp', { type: 'text', placeholder: 'src/main.lua' })) as HTMLInputElement;
		const row2 = append(card, $('.al2-build-two-col'));
		this.uiEntryInput = append(this.mkField(row2, '配置界面 (uiEntry)'), $('input.al2-inp', { type: 'text', placeholder: 'ui/main.lua' })) as HTMLInputElement;
		this.preloadEntryInput = append(this.mkField(row2, '界面预加载 (preloadEntry)'), $('input.al2-inp', { type: 'text', placeholder: 'ui/init.lua' })) as HTMLInputElement;
		this.preserveInput = append(
			this.mkField(card, '升级保留路径（逗号分隔，目录以 / 结尾）'),
			$('input.al2-inp', { type: 'text', placeholder: 'res/config.json' })
		) as HTMLInputElement;
	}

	private buildAssetRow(card: HTMLElement, label: string): { input: HTMLInputElement; preview: HTMLImageElement } {
		const field = this.mkField(card, label);
		const row = append(field, $('.al2-row.al2-build-asset-row'));
		const preview = append(row, $('img.al2-build-thumb.empty', { alt: '' })) as HTMLImageElement;
		const input = append(row, $('input.al2-inp.al2-flex1', { type: 'text', placeholder: '相对路径如 res/brand/icon.png' })) as HTMLInputElement;
		this._register(addDisposableListener(input, 'change', () => void this.updateThumb(input.value, preview)));
		const btnPick = append(row, $('button.al2-btn.xs')) as HTMLButtonElement;
		btnPick.textContent = '选择';
		this._register(addDisposableListener(btnPick, 'click', () => {
			this.pickImageInto(input, preview).catch(err => this.notificationService.error(`选择图片失败: ${errorMessage(err)}`));
		}));
		const btnClear = append(row, $('button.al2-btn.icon', { title: '清除' })) as HTMLButtonElement;
		append(btnClear, $('span.codicon.codicon-close'));
		this._register(addDisposableListener(btnClear, 'click', () => {
			input.value = '';
			void this.updateThumb('', preview);
		}));
		return { input, preview };
	}

	private buildBrandCard(grid: HTMLElement): void {
		const card = this.mkCard(grid, '品牌资源 (PNG / JPG / WebP)');
		const icon = this.buildAssetRow(card, '桌面图标 (android.icon)');
		this.iconInput = icon.input;
		this.iconPreview = icon.preview;
		const splash = this.buildAssetRow(card, '启动图 (android.splash)');
		this.splashInput = splash.input;
		this.splashPreview = splash.preview;
		const floatIcon = this.buildAssetRow(card, '悬浮球图标 (float.icon)');
		this.floatIconInput = floatIcon.input;
		this.floatIconPreview = floatIcon.preview;
	}

	private buildFloatCard(grid: HTMLElement): void {
		const card = this.mkCard(grid, '悬浮球默认配置 (float)');
		const r1 = append(card, $('.al2-build-two-col'));
		this.dockSideSelect = append(this.mkField(r1, '默认停靠边'), $('select.al2-inp')) as HTMLSelectElement;
		append(this.dockSideSelect, $('option', { value: 'left' })).textContent = '左侧 (left)';
		append(this.dockSideSelect, $('option', { value: 'right' })).textContent = '右侧 (right)';
		this.yRatioInput = append(this.mkField(r1, '纵向位置比例 (0~1)'), $('input.al2-inp', { type: 'number', min: '0', max: '1', step: '0.05', value: '0.35' })) as HTMLInputElement;

		const r2 = append(card, $('.al2-build-two-col'));
		this.autoHideInput = append(this.mkField(r2, '空闲贴边隐藏 (ms)'), $('input.al2-inp', { type: 'number', min: '0', step: '500', value: '3000' })) as HTMLInputElement;
		this.idleAlphaInput = append(this.mkField(r2, '空闲透明度 (0.1~1)'), $('input.al2-inp', { type: 'number', min: '0.1', max: '1', step: '0.05', value: '0.6' })) as HTMLInputElement;

		this.volumeKeySelect = append(this.mkField(card, '音量键快捷动作'), $('select.al2-inp')) as HTMLSelectElement;
		const volOpts: Array<[string, string]> = [
			['none', '不启用 (none)'],
			['toggleRun', '启动 / 停止脚本 (toggleRun)'],
			['pauseResume', '暂停 / 恢复脚本 (pauseResume)'],
			['toggleFloat', '显示 / 隐藏悬浮球 (toggleFloat)'],
		];
		for (const [val, text] of volOpts) {
			append(this.volumeKeySelect, $('option', { value: val })).textContent = text;
		}

		const hudLbl = append(card, $('label.al2-build-check'));
		this.hudEnabledCheck = append(hudLbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
		append(hudLbl, $('span')).textContent = '启用顶部穿透式 HUD 状态条';
	}

	private buildOptionsCard(grid: HTMLElement): void {
		const card = this.mkCard(grid, '构建选项', '.span-2');
		const abiField = this.mkField(card, '目标 ABI 架构（留空则打包全部）');
		const abiRow = append(abiField, $('.al2-build-checks'));
		for (const abi of ALL_ABIS) {
			const lbl = append(abiRow, $('label.al2-build-check'));
			const cb = append(lbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
			this._register(addDisposableListener(cb, 'change', () => this.updateSizeBadge()));
			append(lbl, $('span')).textContent = abi;
			this.abiChecks.set(abi, cb);
		}

		const selRow = append(card, $('.al2-build-two-col'));
		this.launchModeSelect = append(this.mkField(selRow, '独立 App 启动模式'), $('select.al2-inp')) as HTMLSelectElement;
		const modes: Array<[StandaloneLaunchMode, string]> = [
			['showUiThenRun', '先显示配置首页，手动启动 (showUiThenRun)'],
			['runDirectly', '启动后直接运行脚本 (runDirectly)'],
			['showUiAndRun', '显示配置首页并立即运行 (showUiAndRun)'],
		];
		for (const [val, text] of modes) {
			append(this.launchModeSelect, $('option', { value: val })).textContent = text;
		}

		this.buildTypeSelect = append(this.mkField(selRow, '构建类型'), $('select.al2-inp')) as HTMLSelectElement;
		append(this.buildTypeSelect, $('option', { value: 'debug' })).textContent = 'Debug（调试签名，支持 ADB 热推）';
		append(this.buildTypeSelect, $('option', { value: 'release' })).textContent = 'Release（R8 混淆裁剪，私有存储）';
		this._register(addDisposableListener(this.buildTypeSelect, 'change', () => this.updateSizeBadge()));

		const modeRow = append(card, $('.al2-build-two-col'));
		this.buildModeSelect = append(this.mkField(modeRow, '打包引擎'), $('select.al2-inp')) as HTMLSelectElement;
		append(this.buildModeSelect, $('option', { value: 'auto' })).textContent = '自动（优先模板极速打包 2–5s，无需 SDK）';
		append(this.buildModeSelect, $('option', { value: 'template' })).textContent = '仅模板 APK 重打包（无需 Gradle / SDK）';
		append(this.buildModeSelect, $('option', { value: 'gradle' })).textContent = 'Gradle 源码全量构建（高级回退）';
		this._register(addDisposableListener(this.buildModeSelect, 'change', () => this.updateSizeBadge()));

		const protectField = this.mkField(modeRow, '源码保护（仅作用于 src/**/*.lua）');
		const protectRow = append(protectField, $('.al2-build-checks'));
		const bcLbl = append(protectRow, $('label.al2-build-check'));
		this.bytecodeCheck = append(bcLbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
		append(bcLbl, $('span')).textContent = '去符号字节码 (luac -s)';
		const encLbl = append(protectRow, $('label.al2-build-check'));
		this.encryptCheck = append(encLbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
		append(encLbl, $('span')).textContent = '脚本混淆 (AL2E/ChaCha20)';

		this.templateHint = append(card, $('span.al2-build-field-hint'));

		const signRow1 = append(card, $('.al2-build-two-col'));
		this.keystoreProfileInput = append(this.mkField(signRow1, '签名配置名（写入 package.json，不含密钥）'), $('input.al2-inp', { type: 'text', placeholder: 'default（留空使用内置 v1+v2 调试签名）' })) as HTMLInputElement;
		this._register(addDisposableListener(this.keystoreProfileInput, 'change', () => void this.loadSigningSecret(this.keystoreProfileInput.value)));
		const ksField = this.mkField(signRow1, 'Keystore 路径（仅存本机 SecretStorage）');
		const ksRow = append(ksField, $('.al2-row'));
		this.keystorePathInput = append(ksRow, $('input.al2-inp.al2-flex1', { type: 'text', placeholder: '可选 .jks / .keystore / .p12' })) as HTMLInputElement;
		const btnPickKs = append(ksRow, $('button.al2-btn.xs')) as HTMLButtonElement;
		btnPickKs.textContent = '选择';
		this._register(addDisposableListener(btnPickKs, 'click', () => {
			void (async () => {
				try {
					const res = await this.fileDialogService.showOpenDialog({
						filters: [{ name: 'Keystore', extensions: ['jks', 'keystore', 'p12', 'pfx'] }],
						openLabel: '选择签名文件',
					});
					if (res?.[0]) {
						await this.service.allowUserSelectedPaths([res[0].fsPath]);
						this.keystorePathInput.value = res[0].fsPath;
					}
				} catch (err) {
					this.notificationService.error(`选择签名文件失败: ${errorMessage(err)}`);
				}
			})();
		}));

		const signRow2 = append(card, $('.al2-build-two-col'));
		this.keystoreAliasInput = append(this.mkField(signRow2, 'Key Alias（仅存本机）'), $('input.al2-inp', { type: 'text', placeholder: 'key0' })) as HTMLInputElement;
		const passCol = append(this.mkField(signRow2, 'Store / Key 密码（仅存本机）'), $('.al2-row'));
		this.keystorePassInput = append(passCol, $('input.al2-inp.al2-flex1', { type: 'password', placeholder: 'storePassword' })) as HTMLInputElement;
		this.keyPassInput = append(passCol, $('input.al2-inp.al2-flex1', { type: 'password', placeholder: 'keyPassword（留空同左）' })) as HTMLInputElement;

		const flagsRow = append(card, $('.al2-build-checks'));
		const ocrLbl = append(flagsRow, $('label.al2-build-check'));
		this.includeOcrCheck = append(ocrLbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
		this._register(addDisposableListener(this.includeOcrCheck, 'change', () => this.updateSizeBadge()));
		append(ocrLbl, $('span')).textContent = '内置 MNN PP-OCRv6-tiny 中文 OCR 模型';
		this.sizeBadge = append(flagsRow, $('span.al2-build-size-badge'));

		const offLbl = append(flagsRow, $('label.al2-build-check'));
		this.offlineCheck = append(offLbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
		this.offlineCheck.checked = true;
		append(offLbl, $('span')).textContent = '离线构建 (--offline)';

		const instLbl = append(flagsRow, $('label.al2-build-check'));
		this.autoInstallCheck = append(instLbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
		append(instLbl, $('span')).textContent = '构建后自动安装到活动设备';

		const launchLbl = append(flagsRow, $('label.al2-build-check'));
		this.autoLaunchCheck = append(launchLbl, $('input', { type: 'checkbox' })) as HTMLInputElement;
		append(launchLbl, $('span')).textContent = '安装后自动启动';
	}

	private async refreshRepoHint(): Promise<void> {
		const gen = ++this.repoHintGen;
		const [repo, templates, hasLuac] = await Promise.all([
			this.service.backend.resolveEngineRepoPath(this.currentProject?.rootPath).catch(() => undefined),
			this.service.backend.listStandaloneTemplates().catch(() => [] as IAutoLua2TemplateInfo[]),
			this.service.backend.hasLuacBinary().catch(() => false),
		]);
		if (gen !== this.repoHintGen) {
			return; // a newer refresh (project switch) superseded this one
		}
		this.availableTemplates = templates;
		this.hasLuac = hasLuac;
		const tplSummary = templates.length > 0 ? ` · 已检测到 ${templates.length} 个模板 APK` : '';
		this.repoHint.textContent = repo
			? `仓库: ${repo}${tplSummary}`
			: (templates.length > 0 ? `免 SDK 模板模式就绪 (${templates.length} 个模板 APK)` : '未检测到模板 APK 或 autolua2 仓库');
		this.repoHint.classList.toggle('warn', !repo && templates.length === 0);
		this.updateSizeBadge();
	}

	private clearSigningFields(): void {
		this.keystorePathInput.value = '';
		this.keystoreAliasInput.value = '';
		this.keystorePassInput.value = '';
		this.keyPassInput.value = '';
	}

	private async loadSigningSecret(profileName: string): Promise<void> {
		const gen = ++this.signingLoadGen;
		// Always clear first: never let the previous project's/profile's credentials leak into (and be saved under) a new profile.
		this.clearSigningFields();
		const prof = profileName.trim();
		if (!prof) {
			return;
		}
		try {
			const raw = await this.secretStorageService.get(`autolua2.signing.${prof}`);
			if (gen !== this.signingLoadGen || !raw) { return; }
			const parsed = JSON.parse(raw) as IAutoLua2BuildSigning;
			this.keystorePathInput.value = parsed.keystorePath ?? '';
			this.keystoreAliasInput.value = parsed.keyAlias ?? '';
			this.keystorePassInput.value = parsed.keystorePassword ?? '';
			this.keyPassInput.value = parsed.keyPassword ?? '';
		} catch (err) {
			if (gen === this.signingLoadGen) {
				this.service.logWarn(`读取签名配置「${prof}」失败: ${errorMessage(err)}`);
			}
		}
	}

	private async saveSigningSecret(profileName: string): Promise<IAutoLua2BuildSigning | undefined> {
		const ks = this.keystorePathInput.value.trim();
		const signing: IAutoLua2BuildSigning | undefined = ks ? {
			keystorePath: ks,
			keyAlias: this.keystoreAliasInput.value.trim() || undefined,
			keystorePassword: this.keystorePassInput.value,
			keyPassword: this.keyPassInput.value || this.keystorePassInput.value,
		} : undefined;
		const prof = profileName.trim();
		if (prof && signing) {
			await this.secretStorageService.set(`autolua2.signing.${prof}`, JSON.stringify(signing));
		}
		return signing;
	}

	private syncProjects(forceLoad: boolean): void {
		const projects = this.service.getProjects();
		const prevRoot = this.currentProject?.rootPath;
		fillSelectOptions(this.projectSelect, projects.map(p => ({ value: p.rootPath, label: `${p.name} (v${p.version})` })), undefined, '无可用项目');
		if (projects.length === 0) {
			this.currentProject = undefined;
			this.updateButtons();
			return;
		}
		const target = (prevRoot ? projects.find(p => p.rootPath.toLowerCase() === prevRoot.toLowerCase()) : undefined)
			?? this.service.getActiveProject()
			?? projects[0];
		this.projectSelect.value = target.rootPath;
		if (forceLoad || !this.currentProject || this.currentProject.rootPath.toLowerCase() !== target.rootPath.toLowerCase()) {
			this.loadProjectIntoForm(target);
		}
	}

	private loadProjectIntoForm(proj: AutoLuaProject): void {
		this.currentProject = proj;
		this.projectSelect.value = proj.rootPath;
		const pkg = proj.packageJson;
		const android = pkg.android ?? {};
		const fl = pkg.float ?? {};

		this.appNameInput.value = android.appName ?? proj.name;
		this.appIdInput.value = android.applicationId?.trim() || tryResolveProjectPackageId(pkg) || '';
		this.validateAppIdUi();
		this.versionNameInput.value = pkg.version ?? '1.0.0';
		this.versionCodeInput.value = String(android.versionCode ?? 1);
		this.descInput.value = pkg.description ?? '';

		this.initEntryInput.value = pkg.initEntry === undefined ? 'src/init.lua' : pkg.initEntry;
		this.mainEntryInput.value = pkg.mainEntry ?? 'src/main.lua';
		this.uiEntryInput.value = pkg.uiEntry ?? 'ui/main.lua';
		this.preloadEntryInput.value = pkg.preloadEntry ?? 'ui/init.lua';
		this.preserveInput.value = (android.preserveConfigPaths && android.preserveConfigPaths.length > 0
			? android.preserveConfigPaths
			: ['res/config.json']).join(', ');

		this.iconInput.value = android.icon ?? '';
		this.splashInput.value = android.splash ?? '';
		this.floatIconInput.value = fl.icon ?? '';
		void this.updateThumb(this.iconInput.value, this.iconPreview);
		void this.updateThumb(this.splashInput.value, this.splashPreview);
		void this.updateThumb(this.floatIconInput.value, this.floatIconPreview);

		this.dockSideSelect.value = fl.dockSide === 'right' ? 'right' : 'left';
		this.yRatioInput.value = String(fl.yRatio ?? 0.35);
		this.autoHideInput.value = String(fl.autoHideMs ?? 3000);
		this.idleAlphaInput.value = String(fl.idleAlpha ?? 0.6);
		this.hudEnabledCheck.checked = fl.hudEnabled !== false;
		this.volumeKeySelect.value = fl.volumeKeyAction ?? 'none';

		const savedAbis = android.abis && android.abis.length > 0 ? new Set(android.abis) : new Set(['arm64-v8a']);
		for (const [abi, cb] of this.abiChecks.entries()) {
			cb.checked = savedAbis.has(abi);
		}
		this.includeOcrCheck.checked = Boolean(android.includeOcr);
		this.launchModeSelect.value = android.launchMode ?? 'showUiThenRun';
		this.bytecodeCheck.checked = Boolean(pkg.build?.bytecode);
		this.encryptCheck.checked = Boolean(pkg.build?.encrypt);
		this.keystoreProfileInput.value = pkg.build?.keystoreProfile ?? '';
		void this.loadSigningSecret(this.keystoreProfileInput.value);
		this.updateSizeBadge();
		this.updateButtons();
		void this.refreshRepoHint();
	}

	private validateAppIdUi(): boolean {
		const val = this.appIdInput.value.trim();
		const ok = ANDROID_APP_ID_REGEX.test(val);
		this.appIdStatus.textContent = ok ? '包名格式有效' : '格式无效：需类似 com.example.myapp';
		this.appIdStatus.classList.toggle('ok', ok);
		this.appIdStatus.classList.toggle('err', !ok);
		return ok;
	}

	private updateSizeBadge(): void {
		const isRelease = this.buildTypeSelect.value === 'release';
		const ocr = this.includeOcrCheck.checked;
		const abis = this.getSelectedAbis();
		const abiCount = abis.length > 0 ? abis.length : 4;
		const baseLow = isRelease ? 4 : 10;
		const baseHigh = isRelease ? 6 : 14;
		const extraAbi = (abiCount - 1) * (isRelease ? 2 : 5);
		const ocrLow = ocr ? 4 : 0;
		const ocrHigh = ocr ? 5 : 0;
		this.sizeBadge.textContent = `预计 ~${baseLow + extraAbi + ocrLow}–${baseHigh + extraAbi + ocrHigh} MB${ocr ? ' (含 OCR)' : ''}`;
		if (this.templateHint) {
			const variant = isRelease ? 'release' : 'debug';
			const reqAbis = (abis.length > 0 ? abis : ['arm64-v8a']).slice().sort();
			const match = this.availableTemplates.find(t => {
				if (t.variant !== variant || Boolean(t.includeOcr) !== ocr) { return false; }
				const ta = [...(t.abis.length > 0 ? t.abis : [t.abi])].sort();
				return ta.length === reqAbis.length && ta.every((a, i) => a === reqAbis[i]);
			});
			const luacNote = this.hasLuac ? 'luac 5.4 已就绪' : '未检测到 luac 5.4（仅启用 AL2E 混淆，跳过字节码）';
			if (match) {
				this.templateHint.textContent = `✓ 已命中预置模板 ${match.id} (${(match.bytes / 1024 / 1024).toFixed(2)} MB)，支持免 SDK 秒级出包 · ${luacNote}`;
				this.templateHint.classList.add('ok');
				this.templateHint.classList.remove('err');
			} else {
				const listStr = this.availableTemplates.length > 0
					? `可用模板: ${this.availableTemplates.map(t => t.id).join(', ')}`
					: '尚无预置模板（将回退 Gradle 构建）';
				this.templateHint.textContent = `当前组合 (${variant} / ${reqAbis.join(',')} / ${ocr ? 'ocr' : 'noocr'}) 未命中模板，${listStr} · ${luacNote}`;
				this.templateHint.classList.remove('ok');
			}
		}
	}

	private getSelectedAbis(): string[] {
		const list: string[] = [];
		for (const [abi, cb] of this.abiChecks.entries()) {
			if (cb.checked) { list.push(abi); }
		}
		return list;
	}

	private async pickImageInto(input: HTMLInputElement, preview: HTMLImageElement): Promise<void> {
		const defaultUri = this.currentProject ? toFileUri(this.currentProject.rootPath) : undefined;
		const picked = await this.fileDialogService.showOpenDialog({
			defaultUri,
			filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
			openLabel: '选择图片',
		});
		if (!picked?.[0]) { return; }
		const chosen = picked[0].fsPath;
		await this.service.allowUserSelectedPaths([chosen]);
		input.value = this.currentProject ? toRelativeIfInside(this.currentProject.rootPath, chosen) : chosen;
		await this.updateThumb(input.value, preview);
	}

	private async updateThumb(spec: string, img: HTMLImageElement): Promise<void> {
		const gen = (this.thumbGen.get(img) ?? 0) + 1;
		this.thumbGen.set(img, gen);
		const trimmed = spec.trim();
		const project = this.currentProject;
		if (!trimmed || !project) {
			img.removeAttribute('src');
			img.classList.add('empty');
			return;
		}
		const full = isAbsoluteFsPath(trimmed) ? trimmed : joinFsPath(project.rootPath, trimmed);
		try {
			const b64 = await this.service.backend.readFileBase64(full);
			if (this.thumbGen.get(img) !== gen) { return; } // superseded by a newer request
			img.src = `data:${inferImageMime(full)};base64,${b64}`;
			img.classList.remove('empty');
		} catch {
			if (this.thumbGen.get(img) !== gen) { return; }
			img.removeAttribute('src');
			img.classList.add('empty');
		}
	}

	private buildUpdatedPackageJson(): AutoLuaPackageJson {
		const proj = this.currentProject!;
		const base = proj.packageJson;
		const vc = Math.max(1, Number.parseInt(this.versionCodeInput.value, 10) || 1);
		const preserve = this.preserveInput.value
			.split(/[,;\n]/)
			.map(s => s.trim())
			.filter(Boolean);
		const abis = this.getSelectedAbis();
		const rawY = Number.parseFloat(this.yRatioInput.value);
		const yRatio = Number.isFinite(rawY) ? Math.max(0, Math.min(1, rawY)) : 0.35;
		const autoHideMs = Math.max(0, Number.parseInt(this.autoHideInput.value, 10) || 0);
		const idleAlpha = Math.max(0.1, Math.min(1, Number.parseFloat(this.idleAlphaInput.value) || 0.6));

		const android = {
			...(base.android ?? {}),
			appName: this.appNameInput.value.trim() || proj.name,
			applicationId: this.appIdInput.value.trim() || resolveProjectPackageId(base),
			versionCode: vc,
			launchMode: this.launchModeSelect.value as StandaloneLaunchMode,
			includeOcr: this.includeOcrCheck.checked,
			abis: abis.length > 0 ? abis : undefined,
			icon: this.iconInput.value.trim() || undefined,
			splash: this.splashInput.value.trim() || undefined,
			preserveConfigPaths: preserve.length > 0 ? preserve : ['res/config.json'],
		};
		const floatCfg: AutoLuaFloatConfig = {
			...(base.float ?? {}),
			icon: this.floatIconInput.value.trim() || undefined,
			dockSide: this.dockSideSelect.value === 'right' ? 'right' : 'left',
			yRatio,
			autoHideMs,
			idleAlpha,
			hudEnabled: this.hudEnabledCheck.checked,
			volumeKeyAction: this.volumeKeySelect.value as AutoLuaFloatConfig['volumeKeyAction'],
		};

		const buildCfg = {
			...(base.build ?? {}),
			bytecode: this.bytecodeCheck.checked,
			encrypt: this.encryptCheck.checked,
			keystoreProfile: this.keystoreProfileInput.value.trim() || undefined,
		};

		return {
			...base,
			name: base.name || proj.name,
			version: this.versionNameInput.value.trim() || '1.0.0',
			description: this.descInput.value.trim(),
			initEntry: this.initEntryInput.value.trim(),
			mainEntry: this.mainEntryInput.value.trim() || 'src/main.lua',
			uiEntry: this.uiEntryInput.value.trim() || 'ui/main.lua',
			preloadEntry: this.preloadEntryInput.value.trim() || 'ui/init.lua',
			android,
			float: floatCfg,
			build: buildCfg,
		};
	}

	private async savePackageJson(notify: boolean): Promise<AutoLuaPackageJson | undefined> {
		const project = this.currentProject;
		if (!project) { return undefined; }
		if (!this.validateAppIdUi()) {
			this.notificationService.error('请先修正 android.applicationId 包名格式。');
			return undefined;
		}
		try {
			const updated = this.buildUpdatedPackageJson();
			await this.service.backend.updatePackageJson(project.rootPath, updated);
			await this.service.refreshProjects();
			const fresh = this.service.getProjects().find(p => p.rootPath.toLowerCase() === project.rootPath.toLowerCase());
			if (fresh && this.currentProject?.rootPath.toLowerCase() === project.rootPath.toLowerCase()) {
				this.currentProject = fresh;
			}
			if (notify) {
				this.notificationService.info(`已保存 ${fresh?.name ?? project.name} 的 package.json`);
			}
			return updated;
		} catch (err) {
			const msg = errorMessage(err);
			this.service.logError(`保存 package.json 失败 [${project.name}]`, err);
			this.notificationService.error(`保存 package.json 失败: ${msg}`);
			return undefined;
		}
	}

	private async startBuild(): Promise<void> {
		if (this.building || !this.currentProject) { return; }
		const project = this.currentProject;
		// Lock the UI immediately so a double click cannot start two builds while we await below.
		this.building = true;
		this.updateButtons();
		let started = false;
		try {
			await this.service.assertWorkspaceTrusted('打包独立 APK');
			const saved = await this.savePackageJson(false);
			if (!saved) { return; }

			this.lastApkPath = undefined;
			this.lastBuiltAppId = saved.android?.applicationId;
			this.resetLog('');
			this.setStatus('构建中...', 'running');
			this.updateButtons();

			const signing = await this.saveSigningSecret(this.keystoreProfileInput.value);
			await this.service.backend.startGradleBuild({
				projectRoot: project.rootPath,
				mode: this.buildModeSelect.value as 'auto' | 'template' | 'gradle',
				release: this.buildTypeSelect.value === 'release',
				offline: this.offlineCheck.checked,
				appName: saved.android?.appName,
				applicationId: saved.android?.applicationId,
				versionName: saved.version,
				versionCode: saved.android?.versionCode,
				abis: saved.android?.abis,
				includeOcr: saved.android?.includeOcr,
				launchMode: saved.android?.launchMode,
				icon: saved.android?.icon,
				splash: saved.android?.splash,
				floatIcon: saved.float?.icon,
				preserveConfigPaths: saved.android?.preserveConfigPaths,
				bytecode: saved.build?.bytecode,
				encrypt: saved.build?.encrypt,
				signing,
			});
			started = true;
		} catch (err) {
			const msg = errorMessage(err);
			this.appendLog(`[ERROR] ${msg}`);
			this.setStatus('构建失败', 'error');
			this.notificationService.error(`启动构建失败: ${msg}`);
		} finally {
			if (!started) {
				this.building = false;
				this.updateButtons();
			}
		}
	}

	/** Clears the log; `placeholder` (if non-empty) is shown until the first log line arrives. */
	private resetLog(placeholder: string): void {
		this.logLines = [];
		this.pendingLog = [];
		this.logFlush.clear();
		this.logPre.textContent = placeholder;
		this.logRenderedLines = 0;
		this.logNeedsFullRender = placeholder.length > 0;
	}

	/** Queues a log line; DOM updates are batched once per animation frame. */
	private appendLog(line: string): void {
		this.logLines.push(line);
		this.pendingLog.push(line);
		if (!this.logFlush.value) {
			this.logFlush.value = scheduleAtNextAnimationFrame(getWindow(this.logPre), () => {
				this.logFlush.clear();
				this.flushLog();
			});
		}
	}

	private flushLog(): void {
		const pending = this.pendingLog;
		this.pendingLog = [];
		if (pending.length === 0) {
			return;
		}
		if (this.logNeedsFullRender || this.logLines.length > MAX_LOG_LINES + LOG_TRIM_SLACK) {
			// Rare path: replace placeholder / trim old lines with a single rebuild.
			if (this.logLines.length > MAX_LOG_LINES) {
				this.logLines = this.logLines.slice(this.logLines.length - MAX_LOG_LINES);
			}
			this.logPre.textContent = this.logLines.join('\n');
			this.logRenderedLines = this.logLines.length;
			this.logNeedsFullRender = false;
		} else {
			// Hot path: append one text node per frame (no re-serialisation of the whole log).
			const prefix = this.logRenderedLines > 0 ? '\n' : '';
			this.logPre.appendChild(this.logPre.ownerDocument.createTextNode(prefix + pending.join('\n')));
			this.logRenderedLines += pending.length;
		}
		this.logPre.scrollTop = this.logPre.scrollHeight;
	}

	private handleBuildEvent(ev: IAutoLua2BuildEvent): void {
		if (ev.type === 'start') {
			this.building = true;
			this.setStatus('构建中...', 'running');
			if (ev.command) { this.appendLog(`$ ${ev.command}`); }
			this.updateButtons();
		} else if (ev.type === 'stdout' && ev.line !== undefined) {
			this.appendLog(ev.line);
		} else if (ev.type === 'stderr' && ev.line !== undefined) {
			this.appendLog(`[stderr] ${ev.line}`);
		} else if (ev.type === 'error') {
			this.building = false;
			this.setStatus('构建失败', 'error');
			if (ev.message) { this.appendLog(`[ERROR] ${ev.message}`); }
			this.updateButtons();
		} else if (ev.type === 'done') {
			this.building = false;
			if (ev.message) { this.appendLog(`\n=== ${ev.message} ===`); }
			if (ev.exitCode === 0) {
				this.lastApkPath = ev.apkPath;
				this.setStatus('构建成功', 'ok');
				this.notificationService.info(ev.apkPath ? `独立 APK 构建成功: ${ev.apkPath}` : '独立 APK 构建成功');
				if (this.autoInstallCheck.checked && ev.apkPath) {
					void this.installBuiltApk(this.autoLaunchCheck.checked);
				}
			} else if (ev.exitCode === -1) {
				this.setStatus('已取消', 'idle');
			} else {
				this.setStatus('构建失败', 'error');
				this.notificationService.error(ev.message || '独立 APK 构建失败，请查看构建日志。');
			}
			this.updateButtons();
		}
	}

	private revealApk(): void {
		if (!this.lastApkPath) { return; }
		void this.commandService.executeCommand('revealFileInOS', toFileUri(this.lastApkPath));
	}

	private async installBuiltApk(launchAfter: boolean): Promise<void> {
		if (!this.lastApkPath) { return; }
		const dev = this.service.getActiveDevice();
		if (!dev?.adbSerial) {
			this.notificationService.warn('请先选择一个关联 ADB 的活动设备再安装 APK。');
			return;
		}
		try {
			await this.service.assertWorkspaceTrusted('安装构建产物 APK');
			this.appendLog(`正在安装到 ${dev.name}: ${this.lastApkPath}...`);
			const out = await this.service.backend.installApk(dev.adbSerial, this.lastApkPath);
			this.appendLog(`安装完成: ${out}`);
			this.notificationService.info(`已安装到 ${dev.name}`);
			await this.service.refreshAdb();
			if (launchAfter && this.lastBuiltAppId) {
				await this.service.backend.launchApp(dev.adbSerial, this.lastBuiltAppId, false);
				this.appendLog(`已启动 ${this.lastBuiltAppId}`);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.appendLog(`[ERROR] 安装失败: ${msg}`);
			this.notificationService.error(`安装 APK 失败: ${msg}`);
		}
	}

	private setStatus(text: string, kind: 'idle' | 'running' | 'ok' | 'error'): void {
		this.statusBadge.textContent = text;
		this.statusBadge.className = `al2-build-badge ${kind}`;
	}

	private updateButtons(): void {
		const hasProj = Boolean(this.currentProject);
		this.btnSave.disabled = !hasProj || this.building;
		this.btnBuild.disabled = !hasProj || this.building;
		this.btnCancel.disabled = !this.building;
		this.btnReveal.disabled = !this.lastApkPath;
		this.btnInstall.disabled = !this.lastApkPath || this.building;
	}

	private applyRequest(req: IBuildEditorOpenRequest): void {
		if (req.projectRoot) {
			const found = this.service.getProjects().find(p => p.rootPath.toLowerCase() === req.projectRoot!.toLowerCase());
			if (found) {
				this.loadProjectIntoForm(found);
			}
		} else if (!this.currentProject) {
			this.syncProjects(true);
		}
	}

	override async setInput(input: EditorInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		if (input instanceof BuildEditorInput && input.pendingRequest) {
			const req = input.pendingRequest;
			input.pendingRequest = undefined;
			this.applyRequest(req);
		}
	}

	override layout(_dimension: Dimension): void {
		// Handled via flex CSS layout.
	}

	override focus(): void {
		this.shell?.focus();
	}

	override dispose(): void {
		this.signingLoadGen++;
		this.repoHintGen++;
		super.dispose();
	}
}
