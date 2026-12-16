/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as http from 'http';
import { MAX_KIT_FRAME_SIZE } from './framing.js';

export interface HttpDeployOptions {
  host: string;
  port: number;
  projectName: string;
  token: string;
  zipBuffer: Buffer;
  timeoutMs?: number;
}

export interface HttpDeployResult {
  statusCode: number;
  body: string;
}

/**
 * Deploys a flat-root AutoLua2 project ZIP via DebugServerImp's HTTP endpoint:
 *   POST /<projectName>
 *   Authorization: <raw token>   (NO "Bearer " prefix; omitted when token is empty)
 *   Body: raw ZIP bytes (<= 10 MiB)
 *
 * Note: DebugServerImp returns 200 OK as soon as ProjectManagerImp queues extraction.
 */
export function deployProjectViaHttp(options: HttpDeployOptions): Promise<HttpDeployResult> {
  const { host, port, projectName, token, zipBuffer, timeoutMs = 30000 } = options;

  if (zipBuffer.length > MAX_KIT_FRAME_SIZE) {
    return Promise.reject(
      new Error(
        `项目 ZIP 体积为 ${(zipBuffer.length / 1024 / 1024).toFixed(2)} MiB，超过 AutoLua2 HTTP 调试接口上限 10 MiB。请改用「ADB 直接推送下发」或精简 res/ 资源。`
      )
    );
  }

  // DebugServerImp reads `project = msg.uri().substring(1)` without URL-decoding and only accepts `POST /...`.
  const safePathSegment = projectName.replace(/[\\/:*?"<>|\r\n\s]+/g, '_').replace(/^_+/, '') || 'project';
  const headers: http.OutgoingHttpHeaders = {
    'Content-Type': 'application/octet-stream',
    'Content-Length': zipBuffer.length,
    Connection: 'close',
  };
  if (token.length > 0) {
    headers['Authorization'] = token;
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        method: 'POST',
        path: `/${safePathSegment}`,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const statusCode = res.statusCode ?? 0;
          const body = Buffer.concat(chunks).toString('utf8');
          if (statusCode === 200) {
            resolve({ statusCode, body });
          } else if (statusCode === 401) {
            reject(new Error('HTTP 下发认证失败 (401 Unauthorized)，请检查设备调试令牌 (token) 是否与手机端一致。'));
          } else {
            reject(new Error(`HTTP 下发失败 (HTTP ${statusCode})${body ? `: ${body}` : ''}`));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`HTTP 下发超时 (${timeoutMs}ms)，请确认设备调试服务已开启且网络可达。`));
    });
    req.on('error', (err) => {
      reject(new Error(`HTTP 下发连接失败 (${host}:${port}): ${err.message}`));
    });

    req.write(zipBuffer);
    req.end();
  });
}
