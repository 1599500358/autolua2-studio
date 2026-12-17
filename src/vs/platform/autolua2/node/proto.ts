/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Zero-dependency strict Protobuf3 wire encoder/decoder for AutoLua2 protocols:
// - proto/Authorization.proto
// - proto/interaction.proto
// - proto/RequestResource.proto
// - MLN HotReload PBBaseCommand / PBEntryFileCommand / PBUpdateCommand / PBReloadCommand / PBLogCommand / PBErrorCommand / PBCreateCommand / PBRemoveCommand

export const WIRE_VARINT = 0;
export const WIRE_FIXED64 = 1;
export const WIRE_LENGTH_DELIMITED = 2;
export const WIRE_FIXED32 = 5;

export class ProtoWriter {
  private readonly chunks: Buffer[] = [];
  private total = 0;

  private push(buf: Buffer): void {
    this.chunks.push(buf);
    this.total += buf.length;
  }

  public writeVarint(value: number | bigint): this {
    let v = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
    if (v < 0n) {
      // Protobuf3 int32/int64 negative values are 10-byte two's complement varints.
      v = BigInt.asUintN(64, v);
    }
    const bytes: number[] = [];
    while (v >= 0x80n) {
      bytes.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    bytes.push(Number(v));
    this.push(Buffer.from(bytes));
    return this;
  }

  public writeTag(fieldNumber: number, wireType: number): this {
    return this.writeVarint((fieldNumber << 3) | (wireType & 7));
  }

  public writeInt32(fieldNumber: number, value: number | undefined): this {
    if (!value) return this;
    this.writeTag(fieldNumber, WIRE_VARINT);
    return this.writeVarint(value | 0);
  }

  public writeUInt32(fieldNumber: number, value: number | undefined): this {
    if (!value) return this;
    this.writeTag(fieldNumber, WIRE_VARINT);
    return this.writeVarint(value >>> 0);
  }

  public writeBool(fieldNumber: number, value: boolean | undefined): this {
    if (!value) return this;
    this.writeTag(fieldNumber, WIRE_VARINT);
    return this.writeVarint(1);
  }

  public writeInt64(fieldNumber: number, value: number | bigint | undefined): this {
    if (!value) return this;
    this.writeTag(fieldNumber, WIRE_VARINT);
    return this.writeVarint(value);
  }

  public writeString(fieldNumber: number, value: string | undefined): this {
    if (!value) return this;
    const buf = Buffer.from(value, 'utf8');
    return this.writeBytes(fieldNumber, buf);
  }

  public writeBytes(fieldNumber: number, value: Buffer | Uint8Array | undefined): this {
    if (!value || value.length === 0) return this;
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    this.writeTag(fieldNumber, WIRE_LENGTH_DELIMITED);
    this.writeVarint(buf.length);
    this.push(buf);
    return this;
  }

  public finish(): Buffer {
    return this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.total);
  }
}

export class ProtoReader {
  private pos = 0;

  constructor(private readonly buf: Buffer) {}

  public hasMore(): boolean {
    return this.pos < this.buf.length;
  }

  public readVarintBigInt(): bigint {
    let result = 0n;
    let shift = 0n;
    while (this.pos < this.buf.length) {
      const byte = this.buf[this.pos++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result;
      }
      shift += 7n;
      if (shift > 70n) {
        throw new Error('Malformed protobuf varint (>10 bytes)');
      }
    }
    throw new Error('Unexpected EOF while reading protobuf varint');
  }

  public readUInt32(): number {
    return Number(BigInt.asUintN(32, this.readVarintBigInt()));
  }

  public readInt32(): number {
    return Number(BigInt.asIntN(32, this.readVarintBigInt()));
  }

  public readBool(): boolean {
    return this.readVarintBigInt() !== 0n;
  }

  public readInt64(): bigint {
    return BigInt.asIntN(64, this.readVarintBigInt());
  }

  public readTag(): { fieldNumber: number; wireType: number } {
    const tag = this.readUInt32();
    return { fieldNumber: tag >>> 3, wireType: tag & 7 };
  }

  public readBytes(): Buffer {
    const len = this.readUInt32();
    if (this.pos + len > this.buf.length) {
      throw new Error(`Unexpected EOF while reading protobuf bytes (need ${len}, have ${this.buf.length - this.pos})`);
    }
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return Buffer.from(slice);
  }

  public readString(): string {
    return this.readBytes().toString('utf8');
  }

  public skip(wireType: number): void {
    switch (wireType) {
      case WIRE_VARINT:
        this.readVarintBigInt();
        break;
      case WIRE_FIXED64:
        this.pos += 8;
        break;
      case WIRE_LENGTH_DELIMITED: {
        const len = this.readUInt32();
        this.pos += len;
        break;
      }
      case WIRE_FIXED32:
        this.pos += 4;
        break;
      default:
        throw new Error(`Unsupported protobuf wireType: ${wireType}`);
    }
    if (this.pos > this.buf.length) {
      throw new Error('Unexpected EOF while skipping protobuf field');
    }
  }
}

// ==================== Message Type Constants ====================

export const ServerMessageType = {
  AUTH_REQUEST: 100,
  AUTH_RESPONSE: 101,
  GET_RESOURCE_REQUEST: 102,
  GET_RESOURCE_RESPONSE: 103,
} as const;

export const SessionType = {
  NONE: 0,
  KIT_AUTO_LUA_DEBUG: 1,
  WORKER_AUTO_LUA_DEBUG: 2,
  UI_DEBUG: 3,
} as const;
export type SessionTypeValue = (typeof SessionType)[keyof typeof SessionType];

export const InteractionType = {
  kUnknown: 0,
  kExecuteCode: 1,
  kInterrupt: 2,
  kPause: 3,
  kResume: 4,
  kNotifyState: 5,
  kGetCode: 6,
  kGetCodeResponse: 7,
  kGetResource: 8,
  kGetResourceResponse: 9,
  kRpc: 10,
  kRpcResponse: 11,
  kLog: 14,
  kStartDebuggerCommand: 15,
  kStopDebuggerCommand: 16,
  kStopEngineCommand: 17,
  kSetRootDirCommand: 18,
  kScreenShotRequest: 19,
  kScreenShotResponse: 20,
  kDumpNodeRequest: 21,
  kDumpNodeResponse: 22,
} as const;

export const CodeType = {
  kTextOrBinary: 0,
  kText: 1,
  kBinary: 2,
} as const;

export const CodeFromType = {
  kFile: 0,
  kModule: 1,
} as const;

export const NotificationSource = {
  kDebugger: 0,
  kEngine: 1,
  kWorker: 2,
} as const;

export const ResponseResult = {
  kSuccess: 0,
  kUnknownError: 1,
  kServiceNotFound: 2,
  kMethodNotFound: 3,
} as const;

export const AppResourceType = {
  UNKNOWN: 0,
  UI_CODE: 1,
  BACKEND_CODE: 2,
  RESOURCE: 3,
} as const;

export const MlnInstruction = {
  PING: 0,
  PONG: 1,
  ENTRY_FILE: 2,
  UPDATE: 3,
  RELOAD: 4,
  DEVICE: 5,
  LOG: 6,
  ERROR: 7,
  CLOSE: 8,
  MOVE: 9,
  RENAME: 10,
  REMOVE: 11,
  CREATE: 12,
  IPADDRESS: 16,
} as const;

// ==================== Authorization.proto ====================

export interface AuthorizationRequest {
  auth: string;
  sessionType: number;
}

export interface AuthorizationResponse {
  code: number;
  message: string;
  protocolVersion?: number;
  engineVersion?: string;
}

export function encodeAuthorizationRequest(msg: AuthorizationRequest): Buffer {
  return new ProtoWriter().writeString(1, msg.auth).writeInt32(2, msg.sessionType).finish();
}

export function decodeAuthorizationRequest(buf: Buffer): AuthorizationRequest {
  const r = new ProtoReader(buf);
  const out: AuthorizationRequest = { auth: '', sessionType: 0 };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) out.auth = r.readString();
    else if (fieldNumber === 2 && wireType === WIRE_VARINT) out.sessionType = r.readInt32();
    else r.skip(wireType);
  }
  return out;
}

export function encodeAuthorizationResponse(msg: AuthorizationResponse): Buffer {
  return new ProtoWriter()
    .writeInt32(1, msg.code)
    .writeString(2, msg.message)
    .writeUInt32(3, msg.protocolVersion)
    .writeString(4, msg.engineVersion)
    .finish();
}

export function decodeAuthorizationResponse(buf: Buffer): AuthorizationResponse {
  const r = new ProtoReader(buf);
  const out: AuthorizationResponse = { code: 0, message: '' };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === WIRE_VARINT) out.code = r.readInt32();
    else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) out.message = r.readString();
    else if (fieldNumber === 3 && wireType === WIRE_VARINT) out.protocolVersion = r.readUInt32();
    else if (fieldNumber === 4 && wireType === WIRE_LENGTH_DELIMITED) out.engineVersion = r.readString();
    else r.skip(wireType);
  }
  return out;
}

// ==================== interaction.proto ====================

export interface ExecuteCode {
  codeType: number;
  code: Buffer;
  transient?: boolean;
  debugBootstrap?: Buffer;
}

export function encodeExecuteCode(msg: ExecuteCode): Buffer {
  return new ProtoWriter()
    .writeInt32(2, msg.codeType)
    .writeBytes(3, msg.code)
    .writeBool(4, msg.transient)
    .writeBytes(5, msg.debugBootstrap)
    .finish();
}

export function decodeExecuteCode(buf: Buffer): ExecuteCode {
  const r = new ProtoReader(buf);
  const out: ExecuteCode = { codeType: 0, code: Buffer.alloc(0) };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 2 && wireType === WIRE_VARINT) out.codeType = r.readInt32();
    else if (fieldNumber === 3 && wireType === WIRE_LENGTH_DELIMITED) out.code = r.readBytes();
    else if (fieldNumber === 4 && wireType === WIRE_VARINT) out.transient = r.readBool();
    else if (fieldNumber === 5 && wireType === WIRE_LENGTH_DELIMITED) out.debugBootstrap = r.readBytes();
    else r.skip(wireType);
  }
  return out;
}

export interface NotifyState {
  state: number;
  other: number;
}

export function encodeNotifyState(msg: NotifyState): Buffer {
  return new ProtoWriter().writeInt32(1, msg.state).writeInt32(2, msg.other).finish();
}

export function decodeNotifyState(buf: Buffer): NotifyState {
  const r = new ProtoReader(buf);
  const out: NotifyState = { state: 0, other: 0 };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === WIRE_VARINT) out.state = r.readInt32();
    else if (fieldNumber === 2 && wireType === WIRE_VARINT) out.other = r.readInt32();
    else r.skip(wireType);
  }
  return out;
}

export interface GetCodeRequest {
  id: number;
  fromType: number;
  path: string;
}

export function encodeGetCodeRequest(msg: GetCodeRequest): Buffer {
  return new ProtoWriter().writeUInt32(1, msg.id).writeInt32(2, msg.fromType).writeString(3, msg.path).finish();
}

export function decodeGetCodeRequest(buf: Buffer): GetCodeRequest {
  const r = new ProtoReader(buf);
  const out: GetCodeRequest = { id: 0, fromType: 0, path: '' };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === WIRE_VARINT) out.id = r.readUInt32();
    else if (fieldNumber === 2 && wireType === WIRE_VARINT) out.fromType = r.readInt32();
    else if (fieldNumber === 3 && wireType === WIRE_LENGTH_DELIMITED) out.path = r.readString();
    else r.skip(wireType);
  }
  return out;
}

export interface GetCodeResponse {
  id: number;
  codeType: number;
  data: Buffer;
}

export function encodeGetCodeResponse(msg: GetCodeResponse): Buffer {
  return new ProtoWriter().writeUInt32(1, msg.id).writeInt32(3, msg.codeType).writeBytes(4, msg.data).finish();
}

export function decodeGetCodeResponse(buf: Buffer): GetCodeResponse {
  const r = new ProtoReader(buf);
  const out: GetCodeResponse = { id: 0, codeType: 0, data: Buffer.alloc(0) };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === WIRE_VARINT) out.id = r.readUInt32();
    else if (fieldNumber === 3 && wireType === WIRE_VARINT) out.codeType = r.readInt32();
    else if (fieldNumber === 4 && wireType === WIRE_LENGTH_DELIMITED) out.data = r.readBytes();
    else r.skip(wireType);
  }
  return out;
}

export interface WorkerGetResourceRequest {
  id: number;
  path: string;
}

export function encodeWorkerGetResourceRequest(msg: WorkerGetResourceRequest): Buffer {
  return new ProtoWriter().writeUInt32(1, msg.id).writeString(2, msg.path).finish();
}

export function decodeWorkerGetResourceRequest(buf: Buffer): WorkerGetResourceRequest {
  const r = new ProtoReader(buf);
  const out: WorkerGetResourceRequest = { id: 0, path: '' };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === WIRE_VARINT) out.id = r.readUInt32();
    else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) out.path = r.readString();
    else r.skip(wireType);
  }
  return out;
}

export interface WorkerGetResourceResponse {
  id: number;
  data: Buffer;
}

export function encodeWorkerGetResourceResponse(msg: WorkerGetResourceResponse): Buffer {
  return new ProtoWriter().writeUInt32(1, msg.id).writeBytes(3, msg.data).finish();
}

export function decodeWorkerGetResourceResponse(buf: Buffer): WorkerGetResourceResponse {
  const r = new ProtoReader(buf);
  const out: WorkerGetResourceResponse = { id: 0, data: Buffer.alloc(0) };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === WIRE_VARINT) out.id = r.readUInt32();
    else if (fieldNumber === 3 && wireType === WIRE_LENGTH_DELIMITED) out.data = r.readBytes();
    else r.skip(wireType);
  }
  return out;
}

export interface LogCommand {
  source: string;
  message: string;
  line: number;
  level: number;
}

export function encodeLogCommand(msg: LogCommand): Buffer {
  return new ProtoWriter()
    .writeString(1, msg.source)
    .writeString(2, msg.message)
    .writeInt32(3, msg.line)
    .writeInt32(4, msg.level)
    .finish();
}

export function decodeLogCommand(buf: Buffer): LogCommand {
  const r = new ProtoReader(buf);
  const out: LogCommand = { source: '', message: '', line: 0, level: 0 };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) out.source = r.readString();
    else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) out.message = r.readString();
    else if (fieldNumber === 3 && wireType === WIRE_VARINT) out.line = r.readInt32();
    else if (fieldNumber === 4 && wireType === WIRE_VARINT) out.level = r.readInt32();
    else r.skip(wireType);
  }
  return out;
}

export interface ScreenShotRequest {
  format?: number; // 0 = PNG, 1 = JPEG
  quality?: number; // 1..100
  maxWidth?: number; // 0 = original
}

export function encodeScreenShotRequest(msg?: ScreenShotRequest): Buffer {
  if (!msg) return Buffer.alloc(0);
  return new ProtoWriter()
    .writeUInt32(1, msg.format)
    .writeUInt32(2, msg.quality)
    .writeUInt32(3, msg.maxWidth)
    .finish();
}

export interface ScreenShotResponse {
  data: Buffer;
  format?: number;
  width?: number;
  height?: number;
}

export function encodeScreenShotResponse(msg: ScreenShotResponse): Buffer {
  return new ProtoWriter()
    .writeBytes(1, msg.data)
    .writeUInt32(2, msg.format)
    .writeUInt32(3, msg.width)
    .writeUInt32(4, msg.height)
    .finish();
}

export function decodeScreenShotResponse(buf: Buffer): ScreenShotResponse {
  const r = new ProtoReader(buf);
  const out: ScreenShotResponse = { data: Buffer.alloc(0) };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) out.data = r.readBytes();
    else if (fieldNumber === 2 && wireType === WIRE_VARINT) out.format = r.readUInt32();
    else if (fieldNumber === 3 && wireType === WIRE_VARINT) out.width = r.readUInt32();
    else if (fieldNumber === 4 && wireType === WIRE_VARINT) out.height = r.readUInt32();
    else r.skip(wireType);
  }
  return out;
}

export interface DumpNodeRequest {
  id: number;
  visibleOnly?: boolean;
}

export interface DumpNodeResponse {
  id: number;
  json: string;
  error: string;
}

export function encodeDumpNodeRequest(msg: DumpNodeRequest): Buffer {
  return new ProtoWriter()
    .writeUInt32(1, msg.id)
    .writeBool(2, msg.visibleOnly)
    .finish();
}

export function decodeDumpNodeResponse(buf: Buffer): DumpNodeResponse {
  const r = new ProtoReader(buf);
  const out: DumpNodeResponse = { id: 0, json: '', error: '' };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === WIRE_VARINT) out.id = r.readUInt32();
    else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) out.json = r.readString();
    else if (fieldNumber === 3 && wireType === WIRE_LENGTH_DELIMITED) out.error = r.readString();
    else r.skip(wireType);
  }
  return out;
}

export interface RpcRequest {
  id: number;
  service: string;
  method: string;
  data: Buffer;
  serviceId: number;
}

export function decodeRpcRequest(buf: Buffer): RpcRequest {
  const r = new ProtoReader(buf);
  const out: RpcRequest = { id: 0, service: '', method: '', data: Buffer.alloc(0), serviceId: 0 };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === WIRE_VARINT) out.id = r.readUInt32();
    else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) out.service = r.readString();
    else if (fieldNumber === 3 && wireType === WIRE_LENGTH_DELIMITED) out.method = r.readString();
    else if (fieldNumber === 7 && wireType === WIRE_LENGTH_DELIMITED) out.data = r.readBytes();
    else if (fieldNumber === 8 && wireType === WIRE_VARINT) out.serviceId = r.readUInt32();
    else r.skip(wireType);
  }
  return out;
}

export function encodeRpcResponse(id: number, code: number, data: Buffer): Buffer {
  return new ProtoWriter().writeUInt32(1, id).writeInt32(2, code).writeBytes(3, data).finish();
}

// ==================== RequestResource.proto (102 / 103) ====================

export interface AppGetResourceRequest {
  type: number;
  path: string;
  id: number;
}

export function encodeAppGetResourceRequest(msg: AppGetResourceRequest): Buffer {
  return new ProtoWriter().writeInt32(1, msg.type).writeString(2, msg.path).writeInt32(3, msg.id).finish();
}

export function decodeAppGetResourceRequest(buf: Buffer): AppGetResourceRequest {
  const r = new ProtoReader(buf);
  const out: AppGetResourceRequest = { type: 0, path: '', id: 0 };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === WIRE_VARINT) out.type = r.readInt32();
    else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) out.path = r.readString();
    else if (fieldNumber === 3 && wireType === WIRE_VARINT) out.id = r.readInt32();
    else r.skip(wireType);
  }
  return out;
}

export interface AppGetResourceResponse {
  data: Buffer;
  id: number;
}

export function encodeAppGetResourceResponse(msg: AppGetResourceResponse): Buffer {
  return new ProtoWriter().writeBytes(1, msg.data).writeInt32(2, msg.id).finish();
}

export function decodeAppGetResourceResponse(buf: Buffer): AppGetResourceResponse {
  const r = new ProtoReader(buf);
  const out: AppGetResourceResponse = { data: Buffer.alloc(0), id: 0 };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) out.data = r.readBytes();
    else if (fieldNumber === 2 && wireType === WIRE_VARINT) out.id = r.readInt32();
    else r.skip(wireType);
  }
  return out;
}

// ==================== MLN HotReload PB*Command.proto ====================

export function encodeMlnBaseCommand(instruction: number, version = 1): Buffer {
  return new ProtoWriter()
    .writeInt32(1, version)
    .writeString(2, 'vscode')
    .writeInt32(6, instruction)
    .writeInt64(7, Date.now())
    .finish();
}

export function encodeMlnEntryFileCommand(entryFilePath: string, relativeEntryFilePath: string, params = ''): Buffer {
  return new ProtoWriter()
    .writeBytes(1, encodeMlnBaseCommand(MlnInstruction.ENTRY_FILE))
    .writeString(2, entryFilePath)
    .writeString(3, relativeEntryFilePath)
    .writeString(4, params)
    .finish();
}

export function encodeMlnUpdateCommand(filePath: string, relativeFilePath: string, fileData: Buffer): Buffer {
  return new ProtoWriter()
    .writeBytes(1, encodeMlnBaseCommand(MlnInstruction.UPDATE))
    .writeString(2, filePath)
    .writeString(3, relativeFilePath)
    .writeBytes(4, fileData)
    .finish();
}

export function encodeMlnCreateCommand(filePath: string, relativeFilePath: string, fileData: Buffer): Buffer {
  return new ProtoWriter()
    .writeBytes(1, encodeMlnBaseCommand(MlnInstruction.CREATE))
    .writeString(2, filePath)
    .writeString(3, relativeFilePath)
    .writeBytes(4, fileData)
    .finish();
}

export function encodeMlnRemoveCommand(filePath: string, relativeFilePath: string): Buffer {
  return new ProtoWriter()
    .writeBytes(1, encodeMlnBaseCommand(MlnInstruction.REMOVE))
    .writeString(2, filePath)
    .writeString(3, relativeFilePath)
    .finish();
}

export function encodeMlnReloadCommand(serialNum: string): Buffer {
  return new ProtoWriter()
    .writeBytes(1, encodeMlnBaseCommand(MlnInstruction.RELOAD))
    .writeString(2, serialNum)
    .finish();
}

export interface MlnLogMessage {
  text: string;
  entryFilePath: string;
  relativeEntryFilePath: string;
  isError: boolean;
}

export function decodeMlnLogOrError(buf: Buffer, isError: boolean): MlnLogMessage {
  const r = new ProtoReader(buf);
  const out: MlnLogMessage = { text: '', entryFilePath: '', relativeEntryFilePath: '', isError };
  while (r.hasMore()) {
    const { fieldNumber, wireType } = r.readTag();
    if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) out.text = r.readString();
    else if (fieldNumber === 3 && wireType === WIRE_LENGTH_DELIMITED) out.entryFilePath = r.readString();
    else if (fieldNumber === 4 && wireType === WIRE_LENGTH_DELIMITED) out.relativeEntryFilePath = r.readString();
    else r.skip(wireType);
  }
  return out;
}

export function encodeMlnLogOrError(text: string, entryFilePath = '', relativeEntryFilePath = ''): Buffer {
  return new ProtoWriter()
    .writeBytes(1, encodeMlnBaseCommand(MlnInstruction.LOG))
    .writeString(2, text)
    .writeString(3, entryFilePath)
    .writeString(4, relativeEntryFilePath)
    .finish();
}
