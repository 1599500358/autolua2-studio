/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { IWorkspaceFolder } from '../../../../platform/workspace/common/workspace.js';
import {
	AleState,
	AutoLuaProject,
	ManagedDevice,
} from '../../../../platform/autolua2/common/autolua2TypesModel.js';
import {
	BreakpointMap,
	DBG_RESOURCE_PREFIX,
	PausedFrame,
	PausedPayload,
	buildLuaDebugPayload,
	serializeBreakpointsToLua,
} from '../../../../platform/autolua2/common/luaDebugHook.js';
import { AbstractDebugAdapter } from '../../debug/common/abstractDebugAdapter.js';
import {
	IConfig,
	IDebugAdapter,
	IDebugAdapterFactory,
	IDebugConfigurationProvider,
	IDebugSession,
} from '../../debug/common/debug.js';
import { IAutoLua2WorkbenchService, baseNameFsPath, joinFsPath, waitForWorkerIdle } from './autoLua2Service.js';

interface IAutoLua2LaunchArgs {
	mode?: 'project' | 'file' | 'ui' | 'project+ui';
	projectPath?: string;
	program?: string;
	deviceId?: string;
	host?: string;
	port?: number;
	token?: string;
	enableBreakpoints?: boolean;
	stopOnEntry?: boolean;
}

const THREAD_ID = 1;

function normalizeSlashes(p: string): string {
	return p.replace(/\\/g, '/');
}

export class AutoLua2DebugAdapter extends AbstractDebugAdapter {

	private seq = 1;
	private readonly breakpoints: BreakpointMap = {};
	private launchArgs: IAutoLua2LaunchArgs | undefined;
	private activeDevice: ManagedDevice | undefined;
	private activeProject: AutoLuaProject | undefined;
	private pausedFrames: PausedFrame[] = [];
	private pendingRequestId: number | undefined;
	private pendingEval: ((res: { ok: boolean; result: string }) => void) | undefined;
	private readonly disposables = new DisposableStore();
	private terminated = false;
	private uiOnly = false;

	constructor(private readonly service: IAutoLua2WorkbenchService) {
		super();
	}

	async startSession(): Promise<void> {
		// Ready to accept DAP requests from VS Code's DebugSession.
	}

	async stopSession(): Promise<void> {
		await this.cleanup(true);
	}

	sendMessage(message: DebugProtocol.ProtocolMessage): void {
		if (message.type === 'request') {
			void this.dispatch(message as DebugProtocol.Request);
		}
	}

	private reply(req: DebugProtocol.Request, body?: unknown, success = true, message?: string): void {
		const resp: DebugProtocol.Response = {
			seq: this.seq++,
			type: 'response',
			request_seq: req.seq,
			command: req.command,
			success,
			message,
			body,
		};
		this.acceptMessage(resp);
	}

	private emitEvent(event: string, body?: unknown): void {
		const ev: DebugProtocol.Event = {
			seq: this.seq++,
			type: 'event',
			event,
			body,
		};
		this.acceptMessage(ev);
	}

	private async resolveLocalSource(src: string): Promise<string | undefined> {
		const cleaned = normalizeSlashes(src.replace(/^@/, '')).replace(/^\/+/, '');
		if (!cleaned || cleaned === 'bootstrap' || cleaned === 'debug_bootstrap') {
			return undefined;
		}
		if (/^[a-zA-Z]:\//.test(cleaned) || src.startsWith('/')) {
			return src;
		}
		const root = this.activeProject?.rootPath;
		if (!root) {
			return undefined;
		}
		const candidates = [
			joinFsPath(root, 'src', cleaned),
			joinFsPath(root, 'src', 'libs', cleaned),
			joinFsPath(root, 'ui', cleaned),
			joinFsPath(root, cleaned),
		];
		for (const c of candidates) {
			if (await this.service.backend.fileExists(c)) {
				return c;
			}
		}
		return joinFsPath(root, 'src', cleaned);
	}

	private async output(text: string, category: 'console' | 'stdout' | 'stderr' = 'stdout', source?: string, line?: number): Promise<void> {
		const body: Record<string, unknown> = {
			category,
			output: text.endsWith('\n') ? text : `${text}\n`,
		};
		if (source) {
			const localPath = await this.resolveLocalSource(source);
			body['source'] = localPath
				? { name: baseNameFsPath(localPath), path: localPath }
				: { name: baseNameFsPath(source) };
			if (line && line > 0) {
				body['line'] = line;
			}
		}
		this.emitEvent('output', body);
	}

	private normalizeBreakpointKey(filePath: string): string {
		const root = this.activeProject?.rootPath ?? this.service.getActiveProject()?.rootPath;
		const normFile = normalizeSlashes(filePath).toLowerCase();
		if (root) {
			const srcPrefix = `${normalizeSlashes(joinFsPath(root, 'src')).toLowerCase()}/`;
			if (normFile.startsWith(srcPrefix)) {
				return normFile.slice(srcPrefix.length);
			}
		}
		return baseNameFsPath(normFile);
	}

	private async sendHookCommand(cmd: string): Promise<void> {
		const dev = this.activeDevice;
		const reqId = this.pendingRequestId;
		this.pendingRequestId = undefined;
		if (dev && reqId !== undefined) {
			await this.service.backend.replyDebugIntercept(dev.id, reqId, cmd);
		}
	}

	private async dispatch(req: DebugProtocol.Request): Promise<void> {
		const args = (req.arguments ?? {}) as Record<string, unknown>;
		try {
			switch (req.command) {
				case 'initialize':
					this.reply(req, {
						supportsConfigurationDoneRequest: true,
						supportsTerminateRequest: true,
						supportsConditionalBreakpoints: true,
						supportsEvaluateForHovers: true,
						supportsFunctionBreakpoints: false,
						supportTerminateDebuggee: true,
					});
					this.emitEvent('initialized');
					break;

				case 'setBreakpoints': {
					const source = args['source'] as { path?: string } | undefined;
					const rawBps = (args['breakpoints'] as Array<{ line: number; condition?: string }> | undefined) ?? [];
					const filePath = source?.path ?? '';
					if (filePath) {
						const key = this.normalizeBreakpointKey(filePath);
						this.breakpoints[key] = rawBps.map(b => ({ line: b.line, condition: b.condition }));
					}
					if (this.pendingRequestId !== undefined) {
						await this.sendHookCommand(`b:${serializeBreakpointsToLua(this.breakpoints)}`);
					}
					this.reply(req, { breakpoints: rawBps.map(b => ({ verified: true, line: b.line })) });
					break;
				}

				case 'setExceptionBreakpoints':
					this.reply(req, { breakpoints: [] });
					break;

				case 'launch':
					this.launchArgs = args as IAutoLua2LaunchArgs;
					this.reply(req);
					break;

				case 'configurationDone':
					this.reply(req);
					await this.launchRemote();
					break;

				case 'threads':
					this.reply(req, { threads: [{ id: THREAD_ID, name: 'Lua Worker' }] });
					break;

				case 'stackTrace': {
					const frames = await Promise.all(this.pausedFrames.map(async f => {
						const localPath = await this.resolveLocalSource(f.source);
						return {
							id: f.id,
							name: f.name,
							line: f.line,
							column: 1,
							source: localPath
								? { name: baseNameFsPath(localPath), path: localPath }
								: { name: f.source },
						};
					}));
					this.reply(req, { stackFrames: frames, totalFrames: frames.length });
					break;
				}

				case 'scopes': {
					const frameId = Number(args['frameId'] ?? 0);
					this.reply(req, {
						scopes: [
							{ name: 'Locals (局部变量)', variablesReference: (frameId + 1) * 1000 + 1, expensive: false },
							{ name: 'Upvalues (上值)', variablesReference: (frameId + 1) * 1000 + 2, expensive: false },
						],
					});
					break;
				}

				case 'variables': {
					const ref = Number(args['variablesReference'] ?? 0);
					const frameId = Math.floor(ref / 1000) - 1;
					const kind = ref % 1000;
					const frame = this.pausedFrames.find(f => f.id === frameId);
					const list = frame ? (kind === 1 ? frame.locals : frame.upvalues) : [];
					this.reply(req, {
						variables: list.map(v => ({ name: v.name, value: v.value, type: v.type, variablesReference: 0 })),
					});
					break;
				}

				case 'evaluate': {
					const expr = String(args['expression'] ?? '').trim();
					const frameId = Number(args['frameId'] ?? 0);
					if (!expr) {
						this.reply(req, { result: '', variablesReference: 0 });
						break;
					}
					if (this.pendingRequestId !== undefined) {
						const res = await new Promise<{ ok: boolean; result: string }>(resolve => {
							this.pendingEval = resolve;
							void this.sendHookCommand(`e:${frameId}:${expr}`);
						});
						if (res.ok) {
							this.reply(req, { result: res.result, variablesReference: 0 });
						} else {
							this.reply(req, undefined, false, res.result);
						}
					} else if (this.activeDevice) {
						const st = await this.service.backend.getWorkerState(this.activeDevice.id);
						if (st === AleState.Idle) {
							await this.service.backend.runCode(this.activeDevice.id, expr, { transient: true });
							this.reply(req, { result: '(已发送至空闲引擎执行)', variablesReference: 0 });
						} else {
							this.reply(req, undefined, false, '脚本正在运行中；请在断点暂停后求值表达式。');
						}
					} else {
						this.reply(req, undefined, false, '未连接调试设备。');
					}
					break;
				}

				case 'continue':
					this.pausedFrames = [];
					if (this.pendingRequestId !== undefined) {
						await this.sendHookCommand('c');
					} else if (this.activeDevice) {
						await this.service.backend.resumeScript(this.activeDevice.id);
					}
					this.reply(req, { allThreadsContinued: true });
					break;

				case 'next':
					this.pausedFrames = [];
					await this.sendHookCommand('n');
					this.reply(req);
					break;

				case 'stepIn':
					this.pausedFrames = [];
					await this.sendHookCommand('s');
					this.reply(req);
					break;

				case 'stepOut':
					this.pausedFrames = [];
					await this.sendHookCommand('o');
					this.reply(req);
					break;

				case 'pause':
					if (this.activeDevice) {
						await this.service.backend.pauseScript(this.activeDevice.id);
						await this.output('[AutoLua2] 已发送暂停信号（支持 sleep 与循环即时暂停）。', 'console');
					}
					this.reply(req);
					break;

				case 'terminate':
				case 'disconnect':
					this.reply(req);
					await this.cleanup(req.command === 'terminate' || Boolean(args['terminateDebuggee']));
					break;

				default:
					this.reply(req);
					break;
			}
		} catch (err) {
			this.reply(req, undefined, false, err instanceof Error ? err.message : String(err));
		}
	}

	private async launchRemote(): Promise<void> {
		const args = this.launchArgs ?? {};
		const mode = args.mode ?? 'project';
		this.uiOnly = mode === 'ui';

		try {
			await this.service.assertWorkspaceTrusted('调试 AutoLua2 脚本');
			if (args.projectPath) {
				await this.service.refreshProjects();
				const found = this.service.getProjects().find(p => p.rootPath.toLowerCase() === args.projectPath!.toLowerCase());
				this.activeProject = found ?? await this.service.addExternalProject(args.projectPath);
			} else if (mode === 'file' && args.program) {
				this.activeProject = this.service.getProjectForFile(args.program) ?? this.service.getActiveProject();
			} else {
				this.activeProject = this.service.getActiveProject();
			}
			if (this.activeProject) {
				await this.service.setActiveProject(this.activeProject.id);
			}

			const settings = this.service.getSettings();
			let device: ManagedDevice | undefined;
			if (args.host) {
				const saved = await this.service.saveDevice({
					name: args.host,
					host: args.host,
					port: args.port ?? settings.defaultPort,
					token: args.token ?? settings.defaultToken,
				});
				device = this.service.getDeviceById(saved.id);
			} else if (args.deviceId) {
				device = this.service.getDeviceById(args.deviceId);
			} else {
				device = this.service.getActiveDevice();
			}

			if (!device) {
				await this.output('未找到可用设备。请先在左侧「设备管理」中添加、扫描或连接设备。', 'stderr');
				this.terminate();
				return;
			}

			if (!(await this.service.confirmDeviceConnection(device))) {
				await this.output('[AutoLua2] 已取消连接未经验证的局域网设备。', 'console');
				this.terminate();
				return;
			}
			await this.output(`[AutoLua2] 正在连接设备: ${device.name}...`, 'console');
			const connectRes = await this.service.backend.ensureConnected(device.id);
			if (connectRes.cancelled) {
				await this.output('[AutoLua2] 连接已取消。', 'console');
				this.terminate();
				return;
			}
			device = connectRes.device;
			this.activeDevice = device;
			await this.service.backend.setDebugInterceptEnabled(device.id, true);

			if (mode === 'ui' || mode === 'project+ui') {
				if (!this.activeProject) {
					throw new Error('UI 调试需要先选择或打开一个 AutoLua2 项目。');
				}
				await this.service.backend.connectUiDebug(device.id);
				await this.service.backend.reloadUi(device.id, this.activeProject.rootPath);
				await this.output('[AutoLua2] UI 热重载已启动（保存 ui/ 文件将自动刷新）。', 'console');
			}

			if (mode === 'ui') {
				return;
			}

			let sawRunning = false;
			let sawEnginePaused = false;
			this.disposables.add(this.service.onDidScriptLog(ev => {
				if (ev.deviceId !== device!.id) {
					return;
				}
				void this.output(ev.entry.message, (ev.entry.isError || ev.entry.level >= 3) ? 'stderr' : 'stdout', ev.entry.source, ev.entry.line);
			}));
			this.disposables.add(this.service.onDidWorkerStateChange(ev => {
				if (ev.deviceId !== device!.id) {
					return;
				}
				if (ev.state === AleState.Running) {
					sawRunning = true;
					if (sawEnginePaused && this.pendingRequestId === undefined) {
						sawEnginePaused = false;
						this.emitEvent('continued', { threadId: THREAD_ID, allThreadsContinued: true });
					}
				} else if (ev.state === AleState.Paused && this.pendingRequestId === undefined) {
					sawRunning = true;
					sawEnginePaused = true;
					this.emitEvent('stopped', { reason: 'pause', threadId: THREAD_ID, allThreadsStopped: true });
				} else if (ev.state === AleState.Idle && sawRunning) {
					sawEnginePaused = false;
					void this.output('[AutoLua2] 脚本执行结束 (IDLE)。', 'console');
					this.terminate();
				}
			}));
			this.disposables.add(this.service.backend.onDidReceiveDebugIntercept(ev => {
				if (ev.deviceId !== device!.id) {
					return;
				}
				const rest = ev.path.slice(DBG_RESOURCE_PREFIX.length);
				if (rest.startsWith('pause:')) {
					this.pendingRequestId = ev.requestId;
					try {
						const payload = JSON.parse(rest.slice('pause:'.length)) as PausedPayload;
						this.pausedFrames = payload.frames ?? [];
						const reason = payload.reason === 'entry' ? 'entry' : payload.reason === 'step' ? 'step' : 'breakpoint';
						this.emitEvent('stopped', { reason, threadId: THREAD_ID, allThreadsStopped: true });
					} catch (e) {
						void this.output(`[AutoLua2] 断点数据解析失败: ${e instanceof Error ? e.message : String(e)}`, 'stderr');
						void this.sendHookCommand('c');
					}
				} else if (rest.startsWith('wait:')) {
					this.pendingRequestId = ev.requestId;
				} else if (rest.startsWith('eval:')) {
					this.pendingRequestId = ev.requestId;
					const cb = this.pendingEval;
					this.pendingEval = undefined;
					if (cb) {
						try {
							cb(JSON.parse(rest.slice('eval:'.length)) as { ok: boolean; result: string });
						} catch (e) {
							cb({ ok: false, result: String(e) });
						}
					}
				} else {
					void this.service.backend.replyDebugIntercept(ev.deviceId, ev.requestId, 'c');
				}
			}));

			let fileCode: string | undefined;
			let fileChunkName: string | undefined;
			if (mode === 'file') {
				if (!args.program) {
					throw new Error('mode="file" 时需要提供 program 文件路径。');
				}
				fileCode = await this.service.backend.readTextFile(args.program);
				fileChunkName = this.normalizeBreakpointKey(args.program);
			} else if (!this.activeProject) {
				throw new Error('未找到活动 AutoLua2 项目，请在左侧「项目管理」中新建或选择一个项目。');
			}

			const wantBreakpoints = args.enableBreakpoints ?? this.service.getEnableBreakpoints();
			const totalBreakpoints = Object.values(this.breakpoints).reduce((sum, list) => sum + list.length, 0);
			if (wantBreakpoints && totalBreakpoints === 0 && !args.stopOnEntry) {
				await this.output(
					'[AutoLua2] 提示：当前未设置断点且未开启 stopOnEntry，本次将以全速无钩子模式运行；如需动态命中断点，请先在行号左侧打断点或在 launch.json 设置 "stopOnEntry": true。',
					'console'
				);
			}
			const { code, debugBootstrap } = buildLuaDebugPayload({
				mode: mode === 'file' ? 'file' : 'project',
				initEntry: this.activeProject?.packageJson.initEntry,
				mainEntry: this.activeProject?.packageJson.mainEntry,
				fileCode,
				fileChunkName,
				enableBreakpoints: wantBreakpoints,
				stopOnEntry: Boolean(args.stopOnEntry),
				breakpoints: this.breakpoints,
			});

			const curState = await this.service.backend.getWorkerState(device.id);
			if (curState !== AleState.Idle) {
				await this.output('[AutoLua2] 检测到设备脚本正在运行，正在先中断旧任务...', 'console');
				await this.service.backend.stopScript(device.id);
				await waitForWorkerIdle(this.service, device.id, 3000);
			}

			await this.output(
				`[AutoLua2] 启动执行: ${mode === 'file' ? baseNameFsPath(args.program!) : `${this.activeProject!.name} v${this.activeProject!.version}`}`,
				'console'
			);
			await this.service.backend.runCode(device.id, code, debugBootstrap ? { debugBootstrap } : undefined);
		} catch (err) {
			await this.output(`[AutoLua2] 启动失败: ${err instanceof Error ? err.message : String(err)}`, 'stderr');
			this.service.logError('DAP 启动失败', err);
			this.terminate();
		}
	}

	private async cleanup(terminateScript: boolean): Promise<void> {
		if (this.pendingRequestId !== undefined) {
			await this.sendHookCommand('q').catch(() => undefined);
		}
		if (this.pendingEval) {
			this.pendingEval({ ok: false, result: '调试会话已结束' });
			this.pendingEval = undefined;
		}
		if (this.activeDevice) {
			const devId = this.activeDevice.id;
			await this.service.backend.setDebugInterceptEnabled(devId, false).catch(() => undefined);
			if (this.uiOnly) {
				await this.service.backend.disconnectUiDebug(devId).catch(() => undefined);
			} else if (terminateScript) {
				await this.service.backend.stopScript(devId).catch(() => undefined);
			}
		}
		this.terminate();
	}

	private terminate(): void {
		if (this.terminated) {
			return;
		}
		this.terminated = true;
		this.disposables.clear();
		this.emitEvent('terminated');
		this._onExit.fire(0);
	}
}

export class AutoLua2DebugAdapterFactory implements IDebugAdapterFactory {
	constructor(private readonly service: IAutoLua2WorkbenchService) { }

	createDebugAdapter(_session: IDebugSession): IDebugAdapter {
		return new AutoLua2DebugAdapter(this.service);
	}

	substituteVariables(_folder: IWorkspaceFolder | undefined, config: IConfig): Promise<IConfig> {
		return Promise.resolve(config);
	}

	runInTerminal(): Promise<number | undefined> {
		return Promise.resolve(undefined);
	}
}

export class AutoLua2DebugConfigurationProvider implements IDebugConfigurationProvider {
	readonly type = 'autolua2';
	readonly triggerKind = 1; // Initial

	constructor(private readonly service: IAutoLua2WorkbenchService) { }

	resolveDebugConfiguration(_folderUri: URI | undefined, debugConfiguration: IConfig, _token: CancellationToken): Promise<IConfig | null | undefined> {
		if (!debugConfiguration.type && !debugConfiguration.request && !debugConfiguration.name) {
			debugConfiguration.type = 'autolua2';
			debugConfiguration.name = 'AutoLua2: 调试当前项目';
			debugConfiguration.request = 'launch';
			(debugConfiguration as unknown as Record<string, unknown>)['mode'] = 'project';
			(debugConfiguration as unknown as Record<string, unknown>)['enableBreakpoints'] = this.service.getEnableBreakpoints();
		}
		return Promise.resolve(debugConfiguration);
	}
}
