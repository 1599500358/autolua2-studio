/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { EventEmitter } from 'events';
import * as fs from 'fs/promises';
import * as net from 'net';
import * as path from 'path';
import { AleState, LogEntry } from '../common/autolua2TypesModel.js';
import {
  AUTH_MESSAGE_MAX_SIZE,
  FrameDecoder,
  MAX_KIT_FRAME_SIZE,
  MAX_WORKER_RX_FRAME_SIZE,
  encodeFrame,
} from './framing.js';
import {
  AppGetResourceRequest,
  AppResourceType,
  CodeFromType,
  CodeType,
  GetCodeRequest,
  InteractionType,
  NotificationSource,
  ResponseResult,
  ServerMessageType,
  SessionType,
  WorkerGetResourceRequest,
  decodeAppGetResourceRequest,
  decodeAuthorizationResponse,
  decodeDumpNodeResponse,
  decodeGetCodeRequest,
  decodeLogCommand,
  decodeNotifyState,
  decodeRpcRequest,
  decodeScreenShotResponse,
  decodeWorkerGetResourceRequest,
  encodeAppGetResourceResponse,
  encodeAuthorizationRequest,
  encodeDumpNodeRequest,
  encodeExecuteCode,
  encodeGetCodeResponse,
  encodeRpcResponse,
  encodeScreenShotRequest,
  encodeWorkerGetResourceResponse,
} from './proto.js';
import { isPathInside } from './shellUtil.js';

export class AuthError extends Error {
  constructor(public readonly code: number, message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

export type DebugResourceInterceptor = (
  req: WorkerGetResourceRequest,
  reply: (data: Buffer) => void
) => boolean;

export interface DebugClientEvents {
  connected: [];
  disconnected: [reason?: string];
  error: [err: Error];
  workerState: [state: AleState];
  log: [entry: LogEntry];
  warning: [message: string];
}

export interface ProjectFileResolver {
  getProjectRoot(): string | undefined;
}

/**
 * Top-level project directories a (possibly untrusted) debug peer may read from. The device
 * protocol only ever needs script code (src/), MLN UI code (ui/) and resources (res/).
 */
const SERVABLE_TOP_DIRS: readonly string[] = ['src', 'ui', 'res'];
/** Path segments that are never served, even inside an allowed top-level dir. */
const DENIED_SEGMENTS = new Set(['.git', '.svn', '.hg', 'node_modules', 'build', '.gradle', '.autolua2']);
/** File names that are never served (secrets, signing material). */
const DENIED_FILE_RE = /^\.env(?:\..*)?$|\.(?:jks|keystore|pem|key|p12|pfx)$/i;
/** Largest file served to the device; leaves headroom for protobuf + frame headers under the 16 MiB frame caps. */
export const MAX_SERVED_FILE_BYTES = Math.min(MAX_WORKER_RX_FRAME_SIZE, MAX_KIT_FRAME_SIZE) - 64 * 1024;

function isServableRelPath(rel: string): boolean {
  const segs = rel.split(/[\\/]+/).filter(Boolean);
  if (segs.length < 2 || !SERVABLE_TOP_DIRS.includes(segs[0].toLowerCase())) {
    return false;
  }
  for (const s of segs) {
    if (s === '.' || s === '..' || DENIED_SEGMENTS.has(s.toLowerCase())) {
      return false;
    }
  }
  return !DENIED_FILE_RE.test(segs[segs.length - 1]);
}

/**
 * Reads `relFromRoot` (relative to the project root) for a debug peer, enforcing:
 * - the path stays inside the project root, also after resolving symlinks (realpath);
 * - it lives under src/, ui/ or res/ and matches no deny pattern (.git, .env, keystores, ...);
 * - it is a regular file no larger than {@link MAX_SERVED_FILE_BYTES}.
 * Returns `undefined` when the file is missing or not servable.
 */
export async function readServableProjectFile(
  projectRoot: string,
  relFromRoot: string,
  onWarning?: (message: string) => void
): Promise<Buffer | undefined> {
  const cleaned = relFromRoot.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) {
    return undefined;
  }
  const root = path.resolve(projectRoot);
  const target = path.resolve(root, cleaned);
  if (!isPathInside(root, target) || !isServableRelPath(path.relative(root, target))) {
    return undefined;
  }
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = await fs.realpath(root);
    realTarget = await fs.realpath(target);
  } catch {
    return undefined;
  }
  if (!isPathInside(realRoot, realTarget) || !isServableRelPath(path.relative(realRoot, realTarget))) {
    onWarning?.(`拒绝向调试对端提供越界文件（符号链接指向项目允许目录之外）: ${cleaned}`);
    return undefined;
  }
  try {
    const st = await fs.stat(realTarget);
    if (!st.isFile()) {
      return undefined;
    }
    if (st.size > MAX_SERVED_FILE_BYTES) {
      onWarning?.(`文件 ${cleaned} 体积为 ${(st.size / 1024 / 1024).toFixed(2)} MiB，超过调试协议单帧上限 ${(MAX_SERVED_FILE_BYTES / 1024 / 1024).toFixed(2)} MiB，已拒绝发送（建议打包独立 APK）。`);
      return undefined;
    }
    return await fs.readFile(realTarget);
  } catch {
    return undefined;
  }
}

export class AutoLuaDebugClient extends EventEmitter {
  private socket: net.Socket | undefined;
  private decoder = new FrameDecoder();
  private authenticated = false;
  private closedManually = false;
  private workerState: AleState = AleState.Idle;
  private _protocolVersion = 1;
  private _engineVersion = '';
  private resourceInterceptor: DebugResourceInterceptor | undefined;
  private pendingScreenshots: Array<{
    resolve: (res: { data: Buffer; format: number; width?: number; height?: number }) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  /**
   * Screenshot responses carry no request id and are matched FIFO. When a request times out the
   * device may still answer it later; those late replies are dropped instead of being handed to
   * the next waiting request. Each slot expires so a genuinely dropped request cannot wedge future
   * screenshots indefinitely.
   */
  private lateScreenshotExpiries: number[] = [];
  private nextDumpNodeId = 1;
  private pendingDumpNodes = new Map<number, {
    resolve: (json: string) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(private readonly resolver: ProjectFileResolver) {
    super();
  }

  public get isConnected(): boolean {
    return this.authenticated && this.socket !== undefined && !this.socket.destroyed;
  }

  public get currentWorkerState(): AleState {
    return this.workerState;
  }

  public get protocolVersion(): number {
    return this._protocolVersion;
  }

  public get engineVersion(): string {
    return this._engineVersion;
  }

  public setResourceInterceptor(interceptor: DebugResourceInterceptor | undefined): void {
    this.resourceInterceptor = interceptor;
  }

  public connect(host: string, port: number, token: string, timeoutMs = 8000): Promise<void> {
    if (this.socket && !this.socket.destroyed) {
      this.disconnect();
    }
    this.closedManually = false;
    this.authenticated = false;
    this.workerState = AleState.Idle;
    this.decoder.reset();

    const authPayload = encodeAuthorizationRequest({
      auth: token,
      sessionType: SessionType.KIT_AUTO_LUA_DEBUG,
    });
    const authFrame = encodeFrame(ServerMessageType.AUTH_REQUEST, authPayload);
    if (authFrame.length > AUTH_MESSAGE_MAX_SIZE) {
      return Promise.reject(new Error(`认证帧超出上限 ${AUTH_MESSAGE_MAX_SIZE} 字节，请缩短 token。`));
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const socket = new net.Socket();
      this.socket = socket;
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 15000);

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error(`连接调试服务超时 (${host}:${port})，请确认手机端 AutoLua2 Agent 已开启调试服务。`));
        }
      }, timeoutMs);

      const failConnect = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          reject(err);
        }
      };

      socket.on('connect', () => {
        socket.write(authFrame);
      });

      socket.on('data', (chunk: Buffer) => {
        try {
          const frames = this.decoder.push(chunk);
          for (const frame of frames) {
            if (!this.authenticated) {
              if (frame.type === ServerMessageType.AUTH_RESPONSE) {
                const resp = decodeAuthorizationResponse(frame.payload);
                if (resp.code === 0) {
                  this.authenticated = true;
                  this._protocolVersion = resp.protocolVersion ?? 1;
                  this._engineVersion = resp.engineVersion ?? '';
                  if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    this.emit('connected');
                    resolve();
                  }
                } else {
                  failConnect(new AuthError(resp.code, `调试认证失败 (code=${resp.code}): ${resp.message || 'token 不匹配'}`));
                }
              } else {
                failConnect(new Error(`认证阶段收到未知消息类型: ${frame.type}`));
              }
            } else {
              this.handleFrame(frame.type, frame.payload);
            }
          }
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          if (!settled) {
            failConnect(error);
          } else {
            this.emit('error', error);
            socket.destroy();
          }
        }
      });

      socket.on('error', (err) => {
        const wrapped = new Error(`TCP 连接错误 (${host}:${port}): ${err.message}`);
        if (!settled) {
          failConnect(wrapped);
        } else if (!this.closedManually) {
          this.emit('error', wrapped);
        }
      });

      socket.on('close', () => {
        clearTimeout(timer);
        if (this.socket === socket) {
          this.socket = undefined;
        }
        const wasAuth = this.authenticated;
        this.authenticated = false;
        this.rejectPendingScreenshots(new Error('调试连接已断开'));
        if (!settled) {
          settled = true;
          reject(
            new Error(
              `连接被对端关闭 (${host}:${port})，常见原因：调试令牌 (token) 不匹配或目标端口不是 AutoLua2 调试服务。`
            )
          );
          return;
        }
        if (wasAuth) {
          this.emit('disconnected', this.closedManually ? 'manual' : 'closed');
        }
      });

      socket.connect(port, host);
    });
  }

  /** Disconnects and detaches all listeners (a no-op 'error' handler stays to avoid unhandled 'error' throws). */
  public dispose(): void {
    this.disconnect();
    this.resourceInterceptor = undefined;
    this.removeAllListeners();
    this.on('error', () => { /* disposed */ });
  }

  public disconnect(): void {
    this.closedManually = true;
    this.rejectPendingScreenshots(new Error('调试连接已手动断开'));
    if (this.socket) {
      const sock = this.socket;
      this.socket = undefined;
      try {
        sock.end();
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.authenticated = false;
  }

  private sendRaw(type: number, payload?: Buffer, warnOnWorkerLimit = true): void {
    if (!this.isConnected || !this.socket) {
      throw new Error('尚未连接到 AutoLua2 调试服务。');
    }
    const frame = encodeFrame(type, payload);
    if (frame.length > MAX_KIT_FRAME_SIZE) {
      throw new Error(`发送帧过大 (${frame.length} B)，超过 DebugServerImp 上限 ${(MAX_KIT_FRAME_SIZE / 1024 / 1024).toFixed(0)} MiB。`);
    }
    if (warnOnWorkerLimit && frame.length > MAX_WORKER_RX_FRAME_SIZE) {
      this.emit(
        'warning',
        `发送给 C++ 引擎的帧体积为 ${(frame.length / 1024 / 1024).toFixed(2)} MiB，超过 DebugService 接收上限 ${(MAX_WORKER_RX_FRAME_SIZE / 1024 / 1024).toFixed(0)} MiB，可能导致引擎断开连接。`
      );
    }
    this.socket.write(frame);
  }

  public executeCode(
    code: string | Buffer,
    codeType: number = CodeType.kText,
    options?: { transient?: boolean; debugBootstrap?: string | Buffer }
  ): void {
    const codeBuf = Buffer.isBuffer(code) ? code : Buffer.from(code, 'utf8');
    const bootstrapBuf = options?.debugBootstrap
      ? (Buffer.isBuffer(options.debugBootstrap) ? options.debugBootstrap : Buffer.from(options.debugBootstrap, 'utf8'))
      : undefined;
    const payload = encodeExecuteCode({
      codeType,
      code: codeBuf,
      transient: options?.transient,
      debugBootstrap: bootstrapBuf,
    });
    this.sendRaw(InteractionType.kExecuteCode, payload);
  }

  public interrupt(): void {
    this.sendRaw(InteractionType.kInterrupt);
  }

  public pause(): void {
    this.sendRaw(InteractionType.kPause);
  }

  public resume(): void {
    this.sendRaw(InteractionType.kResume);
  }

  public captureScreenshot(
    timeoutMs = 10000,
    options?: { format?: 'png' | 'jpeg'; quality?: number; maxWidth?: number }
  ): Promise<Buffer> {
    return this.captureScreenshotEx(timeoutMs, options).then(r => r.data);
  }

  public captureScreenshotEx(
    timeoutMs = 10000,
    options?: { format?: 'png' | 'jpeg'; quality?: number; maxWidth?: number }
  ): Promise<{ data: Buffer; format: number; width?: number; height?: number }> {
    if (!this.isConnected) {
      return Promise.reject(new Error('未连接到调试服务，无法通过调试协议截图。'));
    }
    const fmt = options?.format === 'jpeg' ? 1 : 0;
    const payload = (fmt !== 0 || options?.quality || options?.maxWidth)
      ? encodeScreenShotRequest({ format: fmt, quality: options?.quality, maxWidth: options?.maxWidth })
      : undefined;
    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.pendingScreenshots.indexOf(entry);
          if (idx >= 0) {
            this.pendingScreenshots.splice(idx, 1);
            this.lateScreenshotExpiries.push(Date.now() + Math.max(timeoutMs, 15000));
          }
          reject(new Error(`调试协议截图超时 (${timeoutMs}ms)，可能原因：设备引擎未连接或未授权 Root。`));
        }, timeoutMs),
      };
      this.pendingScreenshots.push(entry);
      try {
        this.sendRaw(InteractionType.kScreenShotRequest, payload);
      } catch (err) {
        clearTimeout(entry.timer);
        const idx = this.pendingScreenshots.indexOf(entry);
        if (idx >= 0) this.pendingScreenshots.splice(idx, 1);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public dumpNodes(timeoutMs = 8000, visibleOnly = false): Promise<string> {
    if (!this.isConnected) {
      return Promise.reject(new Error('未连接到调试服务，无法通过协议 v2 抓取节点树。'));
    }
    const id = this.nextDumpNodeId++;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingDumpNodes.delete(id);
        reject(new Error(`协议 v2 抓取节点树超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pendingDumpNodes.set(id, { resolve, reject, timer });
      try {
        this.sendRaw(InteractionType.kDumpNodeRequest, encodeDumpNodeRequest({ id, visibleOnly }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingDumpNodes.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public sendWorkerResourceResponse(id: number, data: Buffer): void {
    if (!this.isConnected) return;
    this.sendRaw(InteractionType.kGetResourceResponse, encodeWorkerGetResourceResponse({ id, data }));
  }

  private rejectPendingScreenshots(err: Error): void {
    this.lateScreenshotExpiries = [];
    const pending = this.pendingScreenshots.splice(0);
    for (const item of pending) {
      clearTimeout(item.timer);
      item.reject(err);
    }
    for (const item of this.pendingDumpNodes.values()) {
      clearTimeout(item.timer);
      item.reject(err);
    }
    this.pendingDumpNodes.clear();
  }

  private handleFrame(type: number, payload: Buffer): void {
    switch (type) {
      case InteractionType.kNotifyState: {
        const msg = decodeNotifyState(payload);
        if (msg.other === NotificationSource.kWorker) {
          this.workerState = msg.state as AleState;
          this.emit('workerState', this.workerState);
        }
        break;
      }
      case InteractionType.kLog: {
        const log = decodeLogCommand(payload);
        this.emit('log', {
          source: log.source,
          message: log.message,
          line: log.line,
          level: log.level,
          timestamp: Date.now(),
          isError: log.level >= 3 || (this.protocolVersion < 2 && log.message.includes('stack traceback:')),
        });
        break;
      }
      case InteractionType.kGetCode: {
        const req = decodeGetCodeRequest(payload);
        this.handleGetCode(req).catch((err) => this.emitAsyncFailure('kGetCode', req.path, err));
        break;
      }
      case InteractionType.kGetResource: {
        const req = decodeWorkerGetResourceRequest(payload);
        this.handleWorkerGetResource(req).catch((err) => this.emitAsyncFailure('kGetResource', req.path, err));
        break;
      }
      case ServerMessageType.GET_RESOURCE_REQUEST: {
        const req = decodeAppGetResourceRequest(payload);
        this.handleAppGetResource(req).catch((err) => this.emitAsyncFailure('GET_RESOURCE', req.path, err));
        break;
      }
      case InteractionType.kScreenShotResponse: {
        const resp = decodeScreenShotResponse(payload);
        const now = Date.now();
        while (this.lateScreenshotExpiries.length > 0 && this.lateScreenshotExpiries[0] <= now) {
          this.lateScreenshotExpiries.shift();
        }
        if (this.lateScreenshotExpiries.length > 0) {
          // Late reply to a request that already timed out: drop it so FIFO matching stays aligned.
          this.lateScreenshotExpiries.shift();
          break;
        }
        const pending = this.pendingScreenshots.shift();
        if (pending) {
          clearTimeout(pending.timer);
          if (resp.data.length === 0) {
            pending.reject(new Error('设备返回空截图数据。'));
          } else {
            pending.resolve({
              data: resp.data,
              format: resp.format ?? 0,
              width: resp.width,
              height: resp.height,
            });
          }
        }
        break;
      }
      case InteractionType.kDumpNodeResponse: {
        const resp = decodeDumpNodeResponse(payload);
        const pending = this.pendingDumpNodes.get(resp.id);
        if (pending) {
          this.pendingDumpNodes.delete(resp.id);
          clearTimeout(pending.timer);
          if (resp.error) {
            pending.reject(new Error(resp.error));
          } else {
            pending.resolve(resp.json);
          }
        }
        break;
      }
      case InteractionType.kRpc: {
        const req = decodeRpcRequest(payload);
        if (this.isConnected) {
          const errJson = Buffer.from(JSON.stringify([1, `RPC service not registered: ${req.service}.${req.method}`]));
          this.sendRaw(
            InteractionType.kRpcResponse,
            encodeRpcResponse(req.id, ResponseResult.kServiceNotFound, errJson)
          );
        }
        break;
      }
      default:
        break;
    }
  }

  private emitAsyncFailure(kind: string, reqPath: string | undefined, err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.emit('warning', `处理设备 ${kind} 请求失败 (${reqPath ?? ''}): ${msg}`);
  }

  private readonly warn = (message: string): void => {
    this.emit('warning', message);
  };

  private async handleGetCode(req: GetCodeRequest): Promise<void> {
    const root = this.resolver.getProjectRoot();
    let data: Buffer | undefined;
    if (root && req.path) {
      const normalized = req.path.replace(/\\/g, '/').replace(/^\/+/, '');
      const candidates: string[] = [];
      if (req.fromType === CodeFromType.kModule) {
        const modRel = normalized.replace(/\./g, '/');
        candidates.push(
          `src/${modRel}.lua`,
          `src/libs/${modRel}.lua`,
          `src/${modRel}`,
          `src/libs/${modRel}`,
          `src/${modRel}/init.lua`
        );
      } else {
        // `normalized` itself is only honoured when it already points into src/, ui/ or res/.
        candidates.push(`src/${normalized}`, `src/libs/${normalized}`, normalized);
      }
      for (const rel of candidates) {
        data = await readServableProjectFile(root, rel, this.warn);
        if (data) break;
      }
    }
    if (!this.isConnected) return;
    // Per CommonService.cpp:187-190, when not found reply with codeType=0 and empty data
    // so the engine falls through cleanly to local fallback providers.
    const resp = encodeGetCodeResponse({
      id: req.id,
      codeType: data ? CodeType.kTextOrBinary : CodeType.kTextOrBinary,
      data: data ?? Buffer.alloc(0),
    });
    this.sendRaw(InteractionType.kGetCodeResponse, resp);
  }

  private async handleWorkerGetResource(req: WorkerGetResourceRequest): Promise<void> {
    const interceptor = this.resourceInterceptor;
    if (interceptor) {
      let handled = false;
      try {
        handled = interceptor(req, (data) => {
          try {
            this.sendWorkerResourceResponse(req.id, data);
          } catch (err) {
            this.emitAsyncFailure('kGetResource reply', req.path, err);
          }
        });
      } catch (err) {
        this.emitAsyncFailure('kGetResource interceptor', req.path, err);
        handled = false;
      }
      if (handled) return;
    }
    const root = this.resolver.getProjectRoot();
    let data: Buffer | undefined;
    if (root && req.path) {
      const rel = req.path.replace(/\\/g, '/').replace(/^\/+/, '');
      data = await readServableProjectFile(root, `res/${rel}`, this.warn);
    }
    this.sendWorkerResourceResponse(req.id, data ?? Buffer.alloc(0));
  }

  private async handleAppGetResource(req: AppGetResourceRequest): Promise<void> {
    const data = await resolveAppResource(this.resolver.getProjectRoot(), req, this.warn);
    if (!this.isConnected) return;
    this.sendRaw(
      ServerMessageType.GET_RESOURCE_RESPONSE,
      encodeAppGetResourceResponse({ id: req.id, data: data ?? Buffer.alloc(0) }),
      false
    );
  }
}

export async function resolveAppResource(
  projectRoot: string | undefined,
  req: AppGetResourceRequest,
  onWarning?: (message: string) => void
): Promise<Buffer | undefined> {
  if (!projectRoot || !req.path) return undefined;
  const cleanPath = req.path.split('?')[0].replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanPath) return undefined;
  // Typed requests are rooted at their directory; untyped ones must already name src/, ui/ or res/.
  let prefix = '';
  if (req.type === AppResourceType.UI_CODE) {
    prefix = 'ui/';
  } else if (req.type === AppResourceType.BACKEND_CODE) {
    prefix = 'src/';
  } else if (req.type === AppResourceType.RESOURCE) {
    prefix = 'res/';
  }
  const direct = await readServableProjectFile(projectRoot, `${prefix}${cleanPath}`, onWarning);
  if (direct) return direct;
  if (req.type === AppResourceType.UI_CODE && !cleanPath.endsWith('.lua')) {
    return readServableProjectFile(projectRoot, `${prefix}${cleanPath}.lua`, onWarning);
  }
  return undefined;
}
