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
 *
 * Incoming chunks are queued (no per-chunk concatenation) and only joined once a complete
 * frame is available, so every received byte is copied at most once (O(n) overall even for
 * multi-MiB screenshot frames split into thousands of TCP chunks). Frames contained in a
 * single chunk are returned as zero-copy `subarray` views.
 */
export class FrameDecoder {
  private chunks: Buffer[] = [];
  private total = 0;
  /** Length of the frame currently being assembled (parsed from its header), if known. */
  private expected: number | undefined;
  private readonly maxFrameSize: number;

  constructor(maxFrameSize: number = DEFAULT_MAX_INCOMING_FRAME_SIZE) {
    this.maxFrameSize = maxFrameSize;
  }

  public push(chunk: Buffer): DecodedFrame[] {
    if (chunk.length === 0) {
      return [];
    }
    this.chunks.push(chunk);
    this.total += chunk.length;
    const frames: DecodedFrame[] = [];

    while (this.total >= HEADER_SIZE) {
      if (this.expected === undefined) {
        const totalLen = this.peekHeader().readUInt32BE(0);
        if (totalLen < HEADER_SIZE) {
          this.reset();
          throw new Error(`Invalid AutoLua2 frame length: ${totalLen} (< ${HEADER_SIZE})`);
        }
        if (totalLen > this.maxFrameSize) {
          this.reset();
          throw new Error(`AutoLua2 frame too large: ${totalLen} bytes (max ${this.maxFrameSize})`);
        }
        this.expected = totalLen;
      }
      if (this.total < this.expected) {
        break;
      }
      const frame = this.take(this.expected);
      this.expected = undefined;
      frames.push({ type: frame.readUInt8(4), payload: frame.subarray(HEADER_SIZE) });
    }
    return frames;
  }

  public reset(): void {
    this.chunks = [];
    this.total = 0;
    this.expected = undefined;
  }

  public get bufferedBytes(): number {
    return this.total;
  }

  /** Returns the first HEADER_SIZE buffered bytes without consuming them (caller ensures availability). */
  private peekHeader(): Buffer {
    const first = this.chunks[0];
    if (first.length >= HEADER_SIZE) {
      return first.subarray(0, HEADER_SIZE);
    }
    const header = Buffer.allocUnsafe(HEADER_SIZE);
    let filled = 0;
    for (const c of this.chunks) {
      const n = Math.min(c.length, HEADER_SIZE - filled);
      c.copy(header, filled, 0, n);
      filled += n;
      if (filled >= HEADER_SIZE) {
        break;
      }
    }
    return header;
  }

  /** Consumes exactly `n` buffered bytes (caller ensures availability). */
  private take(n: number): Buffer {
    const first = this.chunks[0];
    if (first.length >= n) {
      const out = first.subarray(0, n);
      if (first.length === n) {
        this.chunks.shift();
      } else {
        this.chunks[0] = first.subarray(n);
      }
      this.total -= n;
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    while (filled < n) {
      const c = this.chunks[0];
      const need = n - filled;
      if (c.length <= need) {
        c.copy(out, filled);
        filled += c.length;
        this.chunks.shift();
      } else {
        c.copy(out, filled, 0, need);
        this.chunks[0] = c.subarray(need);
        filled += need;
      }
    }
    this.total -= n;
    return out;
  }
}
