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
  decodeGetCodeRequest,
  decodeLogCommand,
  decodeNotifyState,
  decodeRpcRequest,
  decodeScreenShotResponse,
  decodeWorkerGetResourceRequest,
  encodeAppGetResourceResponse,
  encodeAuthorizationRequest,
  encodeExecuteCode,
  encodeGetCodeResponse,
  encodeRpcResponse,
  encodeWorkerGetResourceResponse,
} from './proto.js';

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

function safeJoinInside(baseDir: string, relPath: string): string | undefined {
  const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolvedBase = path.resolve(baseDir);
  const target = path.resolve(resolvedBase, cleaned);
  if (target === resolvedBase || target.startsWith(resolvedBase + path.sep)) {
    return target;
  }
  return undefined;
}

async function tryReadFile(filePath: string | undefined): Promise<Buffer | undefined> {
  if (!filePath) return undefined;
  try {
    return await fs.readFile(filePath);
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
  private resourceInterceptor: DebugResourceInterceptor | undefined;
  private pendingScreenshots: Array<{
    resolve: (png: Buffer) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(private readonly resolver: ProjectFileResolver) {
    super();
  }

  public get isConnected(): boolean {
    return this.authenticated && this.socket !== undefined && !this.socket.destroyed;
  }

  public get currentWorkerState(): AleState {
    return this.workerState;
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
          reject(new Error(`连接调试服务超时 (${host}:${port})，请确认手机端 AutoLua2 已开启调试服务。`));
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
                  if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    this.emit('connected');
                    resolve();
                  }
                } else {
                  failConnect(new Error(`调试认证失败 (code=${resp.code}): ${resp.message || 'token 不匹配'}`));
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
      throw new Error(`发送帧过大 (${frame.length} B)，超过 DebugServerImp 上限 10 MiB。`);
    }
    if (warnOnWorkerLimit && frame.length > MAX_WORKER_RX_FRAME_SIZE) {
      this.emit(
        'warning',
        `发送给 C++ 引擎的帧体积为 ${(frame.length / 1024 / 1024).toFixed(2)} MiB，超过 DebugService 默认接收上限 2 MiB，可能导致引擎断开连接。`
      );
    }
    this.socket.write(frame);
  }

  public executeCode(code: string | Buffer, codeType: number = CodeType.kText): void {
    const codeBuf = Buffer.isBuffer(code) ? code : Buffer.from(code, 'utf8');
    const payload = encodeExecuteCode({ codeType, code: codeBuf });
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

  public captureScreenshot(timeoutMs = 10000): Promise<Buffer> {
    if (!this.isConnected) {
      return Promise.reject(new Error('未连接到调试服务，无法通过调试协议截图。'));
    }
    return new Promise<Buffer>((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.pendingScreenshots.indexOf(entry);
          if (idx >= 0) this.pendingScreenshots.splice(idx, 1);
          reject(new Error(`调试协议截图超时 (${timeoutMs}ms)，可能原因：设备引擎未连接或未授权 Root。`));
        }, timeoutMs),
      };
      this.pendingScreenshots.push(entry);
      try {
        this.sendRaw(InteractionType.kScreenShotRequest);
      } catch (err) {
        clearTimeout(entry.timer);
        const idx = this.pendingScreenshots.indexOf(entry);
        if (idx >= 0) this.pendingScreenshots.splice(idx, 1);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public sendWorkerResourceResponse(id: number, data: Buffer): void {
    if (!this.isConnected) return;
    this.sendRaw(InteractionType.kGetResourceResponse, encodeWorkerGetResourceResponse({ id, data }));
  }

  private rejectPendingScreenshots(err: Error): void {
    const pending = this.pendingScreenshots.splice(0);
    for (const item of pending) {
      clearTimeout(item.timer);
      item.reject(err);
    }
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
          isError: log.level >= 3 || log.message.includes('stack traceback:'),
        });
        break;
      }
      case InteractionType.kGetCode: {
        const req = decodeGetCodeRequest(payload);
        void this.handleGetCode(req);
        break;
      }
      case InteractionType.kGetResource: {
        const req = decodeWorkerGetResourceRequest(payload);
        void this.handleWorkerGetResource(req);
        break;
      }
      case ServerMessageType.GET_RESOURCE_REQUEST: {
        const req = decodeAppGetResourceRequest(payload);
        void this.handleAppGetResource(req);
        break;
      }
      case InteractionType.kScreenShotResponse: {
        const resp = decodeScreenShotResponse(payload);
        const pending = this.pendingScreenshots.shift();
        if (pending) {
          clearTimeout(pending.timer);
          if (resp.data.length === 0) {
            pending.reject(new Error('设备返回空截图数据。'));
          } else {
            pending.resolve(resp.data);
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

  private async handleGetCode(req: GetCodeRequest): Promise<void> {
    const root = this.resolver.getProjectRoot();
    let data: Buffer | undefined;
    if (root && req.path) {
      const normalized = req.path.replace(/\\/g, '/').replace(/^\/+/, '');
      const candidates: string[] = [];
      if (req.fromType === CodeFromType.kModule) {
        const modRel = normalized.replace(/\./g, '/');
        candidates.push(
          path.join('src', `${modRel}.lua`),
          path.join('src', 'libs', `${modRel}.lua`),
          path.join('src', modRel),
          path.join('src', 'libs', modRel),
          path.join('src', modRel, 'init.lua')
        );
      } else {
        candidates.push(path.join('src', normalized), path.join('src', 'libs', normalized), normalized);
      }
      for (const rel of candidates) {
        const full = safeJoinInside(root, rel);
        data = await tryReadFile(full);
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
    if (this.resourceInterceptor) {
      const handled = this.resourceInterceptor(req, (data) => {
        this.sendWorkerResourceResponse(req.id, data);
      });
      if (handled) return;
    }
    const root = this.resolver.getProjectRoot();
    let data: Buffer | undefined;
    if (root && req.path) {
      data = await tryReadFile(safeJoinInside(path.join(root, 'res'), req.path));
    }
    this.sendWorkerResourceResponse(req.id, data ?? Buffer.alloc(0));
  }

  private async handleAppGetResource(req: AppGetResourceRequest): Promise<void> {
    const data = await resolveAppResource(this.resolver.getProjectRoot(), req);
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
  req: AppGetResourceRequest
): Promise<Buffer | undefined> {
  if (!projectRoot || !req.path) return undefined;
  const cleanPath = req.path.split('?')[0];
  let baseDir = projectRoot;
  if (req.type === AppResourceType.UI_CODE) {
    baseDir = path.join(projectRoot, 'ui');
  } else if (req.type === AppResourceType.BACKEND_CODE) {
    baseDir = path.join(projectRoot, 'src');
  } else if (req.type === AppResourceType.RESOURCE) {
    baseDir = path.join(projectRoot, 'res');
  }
  const direct = await tryReadFile(safeJoinInside(baseDir, cleanPath));
  if (direct) return direct;
  if (req.type === AppResourceType.UI_CODE && !cleanPath.endsWith('.lua')) {
    return tryReadFile(safeJoinInside(baseDir, `${cleanPath}.lua`));
  }
  return undefined;
}
