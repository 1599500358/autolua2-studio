/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { EventEmitter } from 'events';
import * as fs from 'fs/promises';
import * as net from 'net';
import * as path from 'path';
import { MAX_SERVED_FILE_BYTES, ProjectFileResolver, resolveAppResource } from './debugClient.js';
import { AUTH_MESSAGE_MAX_SIZE, FrameDecoder, encodeFrame } from './framing.js';
import {
  MlnInstruction,
  ServerMessageType,
  SessionType,
  decodeAppGetResourceRequest,
  decodeAuthorizationResponse,
  decodeMlnLogOrError,
  encodeAppGetResourceResponse,
  encodeAuthorizationRequest,
  encodeMlnCreateCommand,
  encodeMlnEntryFileCommand,
  encodeMlnReloadCommand,
  encodeMlnRemoveCommand,
  encodeMlnUpdateCommand,
} from './proto.js';
import { isPathInside } from './shellUtil.js';

async function readUiFileCapped(filePath: string): Promise<Buffer | undefined> {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size > MAX_SERVED_FILE_BYTES) {
      return undefined;
    }
    return await fs.readFile(filePath);
  } catch {
    return undefined;
  }
}

/**
 * TCP client for AutoLua2's UI_DEBUG session (MLN HotReload over 5-byte BE framing).
 * Note: DebugServerImp launches DebugActivity before replying AUTH_RESPONSE(code=0).
 */
export class AutoLuaUiDebugClient extends EventEmitter {
  private socket: net.Socket | undefined;
  private decoder = new FrameDecoder();
  private authenticated = false;
  private closedManually = false;
  private reloadSeq = 0;

  constructor(private readonly resolver: ProjectFileResolver) {
    super();
  }

  public get isConnected(): boolean {
    return this.authenticated && this.socket !== undefined && !this.socket.destroyed;
  }

  public connect(host: string, port: number, token: string, timeoutMs = 12000): Promise<void> {
    if (this.socket && !this.socket.destroyed) {
      this.disconnect();
    }
    this.closedManually = false;
    this.authenticated = false;
    this.decoder.reset();

    const authFrame = encodeFrame(
      ServerMessageType.AUTH_REQUEST,
      encodeAuthorizationRequest({ auth: token, sessionType: SessionType.UI_DEBUG })
    );
    if (authFrame.length > AUTH_MESSAGE_MAX_SIZE) {
      return Promise.reject(new Error(`认证帧超出上限 ${AUTH_MESSAGE_MAX_SIZE} 字节。`));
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
          reject(
            new Error(
              `UI 调试连接超时 (${host}:${port})。请确认手机端 AutoLua2 在前台且允许启动 DebugActivity。`
            )
          );
        }
      }, timeoutMs);

      const fail = (err: Error) => {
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
                  fail(new Error(`UI 调试认证失败 (code=${resp.code}): ${resp.message || 'token 不匹配'}`));
                }
              }
            } else {
              this.handleFrame(frame.type, frame.payload);
            }
          }
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          if (!settled) fail(error);
          else {
            this.emit('error', error);
            socket.destroy();
          }
        }
      });

      socket.on('error', (err) => {
        const wrapped = new Error(`UI 调试 TCP 错误: ${err.message}`);
        if (!settled) fail(wrapped);
        else if (!this.closedManually) this.emit('error', wrapped);
      });

      socket.on('close', () => {
        clearTimeout(timer);
        if (this.socket === socket) this.socket = undefined;
        const wasAuth = this.authenticated;
        this.authenticated = false;
        if (!settled) {
          settled = true;
          reject(new Error(`UI 调试连接被关闭 (${host}:${port})，请检查 token 与调试服务状态。`));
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

  /** Disconnects and detaches all listeners (a no-op 'error' handler stays to avoid unhandled 'error' throws). */
  public dispose(): void {
    this.disconnect();
    this.removeAllListeners();
    this.on('error', () => { /* disposed */ });
  }

  private send(type: number, payload: Buffer): void {
    if (!this.isConnected || !this.socket) {
      throw new Error('尚未连接 UI 热重载调试会话。');
    }
    this.socket.write(encodeFrame(type, payload));
  }

  public setEntryFile(entryFilePath: string, relativeEntryFilePath = 'main.lua', params = ''): void {
    this.send(MlnInstruction.ENTRY_FILE, encodeMlnEntryFileCommand(entryFilePath, relativeEntryFilePath, params));
  }

  public updateFile(filePath: string, relativeFilePath: string, data: Buffer): void {
    this.send(MlnInstruction.UPDATE, encodeMlnUpdateCommand(filePath, relativeFilePath, data));
  }

  public createFile(filePath: string, relativeFilePath: string, data: Buffer): void {
    this.send(MlnInstruction.CREATE, encodeMlnCreateCommand(filePath, relativeFilePath, data));
  }

  public removeFile(filePath: string, relativeFilePath: string): void {
    this.send(MlnInstruction.REMOVE, encodeMlnRemoveCommand(filePath, relativeFilePath));
  }

  public reload(): void {
    this.reloadSeq += 1;
    this.send(MlnInstruction.RELOAD, encodeMlnReloadCommand(String(this.reloadSeq)));
  }

  public async pushAndReloadUi(projectRoot: string, remotePort: number, changedFile?: string): Promise<void> {
    const uiDir = path.join(projectRoot, 'ui');
    const mainFile = path.join(uiDir, 'main.lua');
    const entryUrl = `http://127.0.0.1:${remotePort}/ui/main.lua`;
    this.setEntryFile(entryUrl, 'main.lua', '');
    const mainBytes = await readUiFileCapped(mainFile);
    if (mainBytes) {
      this.updateFile(mainFile, 'main.lua', mainBytes);
    }
    if (changedFile && path.resolve(changedFile) !== path.resolve(mainFile) && isPathInside(uiDir, changedFile)) {
      const rel = path.relative(uiDir, changedFile).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        const bytes = await readUiFileCapped(changedFile);
        if (bytes) {
          this.updateFile(changedFile, rel, bytes);
        }
      }
    }
    this.reload();
  }

  private handleFrame(type: number, payload: Buffer): void {
    if (type === ServerMessageType.GET_RESOURCE_REQUEST) {
      const req = decodeAppGetResourceRequest(payload);
      const warn = (text: string) => this.emit('log', { text, isError: true });
      (async () => {
        const data = await resolveAppResource(this.resolver.getProjectRoot(), req, warn);
        if (this.isConnected && this.socket) {
          this.socket.write(
            encodeFrame(
              ServerMessageType.GET_RESOURCE_RESPONSE,
              encodeAppGetResourceResponse({ id: req.id, data: data ?? Buffer.alloc(0) })
            )
          );
        }
      })().catch((err) => {
        warn(`处理 UI 资源请求失败 (${req.path}): ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (type === MlnInstruction.LOG) {
      this.emit('log', decodeMlnLogOrError(payload, false));
    } else if (type === MlnInstruction.ERROR) {
      this.emit('log', decodeMlnLogOrError(payload, true));
    }
  }
}
