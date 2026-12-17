/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
export const HEADER_SIZE = 5;
export const AUTH_MESSAGE_MAX_SIZE = 1024;
export const MAX_KIT_FRAME_SIZE = 16 * 1024 * 1024; // DebugServerImp Netty MAX_FRAME_SIZE (16 MiB)
export const MAX_WORKER_RX_FRAME_SIZE = 16 * 1024 * 1024; // C++ DebugService package_max_length (16 MiB)
export const DEFAULT_MAX_INCOMING_FRAME_SIZE = 32 * 1024 * 1024; // Allow large PNG screenshots from worker

export interface DecodedFrame {
  type: number;
  payload: Buffer;
}

/**
 * Encodes a single AutoLua2 binary TCP frame:
 * [4-byte big-endian total_len (5 + payload.length)] [1-byte msg_type] [payload]
 */
export function encodeFrame(type: number, payload?: Buffer): Buffer {
  const bodyLen = payload ? payload.length : 0;
  const totalLen = HEADER_SIZE + bodyLen;
  const buf = Buffer.allocUnsafe(totalLen);
  buf.writeUInt32BE(totalLen, 0);
  buf.writeUInt8(type & 0xff, 4);
  if (payload && bodyLen > 0) {
    payload.copy(buf, HEADER_SIZE);
  }
  return buf;
}

/**
 * Streaming decoder for AutoLua2's 5-byte-header big-endian TCP framing.
 * Handles arbitrary TCP chunk splitting and coalescing.
 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxFrameSize: number;

  constructor(maxFrameSize: number = DEFAULT_MAX_INCOMING_FRAME_SIZE) {
    this.maxFrameSize = maxFrameSize;
  }

  public push(chunk: Buffer): DecodedFrame[] {
    if (chunk.length === 0) {
      return [];
    }
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const frames: DecodedFrame[] = [];
    let offset = 0;

    while (this.buffer.length - offset >= HEADER_SIZE) {
      const totalLen = this.buffer.readUInt32BE(offset);
      if (totalLen < HEADER_SIZE) {
        this.buffer = Buffer.alloc(0);
        throw new Error(`Invalid AutoLua2 frame length: ${totalLen} (< ${HEADER_SIZE})`);
      }
      if (totalLen > this.maxFrameSize) {
        this.buffer = Buffer.alloc(0);
        throw new Error(`AutoLua2 frame too large: ${totalLen} bytes (max ${this.maxFrameSize})`);
      }
      if (this.buffer.length - offset < totalLen) {
        break;
      }
      const type = this.buffer.readUInt8(offset + 4);
      const payload = Buffer.from(this.buffer.subarray(offset + HEADER_SIZE, offset + totalLen));
      frames.push({ type, payload });
      offset += totalLen;
    }

    if (offset > 0) {
      this.buffer = offset === this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(offset));
    }
    return frames;
  }

  public reset(): void {
    this.buffer = Buffer.alloc(0);
  }

  public get bufferedBytes(): number {
    return this.buffer.length;
  }
}
