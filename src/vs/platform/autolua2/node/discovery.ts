/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as dgram from 'dgram';
import * as os from 'os';

export const DISCOVERY_REQUEST = 'AutoLuaEngine,Where are you?';
export const DISCOVERY_RESPONSE = 'AutoLuaKit,I am here!';

export interface DiscoveredDevice {
  host: string;
  port: number;
  discoveredAt: number;
  /**
   * Always true: the UDP discovery handshake is unauthenticated, so any LAN host can claim to be
   * an AutoLua2 device. Callers must treat the host as untrusted until the user confirms it.
   */
  unverified: true;
}

function isPlausibleIPv4(addr: string): boolean {
  const parts = addr.split('.');
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

function ipToInt(ip: string): number {
  const parts = ip.split('.').map((p) => Number(p) & 0xff);
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function intToIp(num: number): string {
  return [(num >>> 24) & 0xff, (num >>> 16) & 0xff, (num >>> 8) & 0xff, num & 0xff].join('.');
}

function getBroadcastTargets(): string[] {
  const targets = new Set<string>(['255.255.255.255']);
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && info.address && info.netmask) {
        const ip = ipToInt(info.address);
        const mask = ipToInt(info.netmask);
        const broadcast = (ip | (~mask >>> 0)) >>> 0;
        targets.add(intToIp(broadcast));
      }
    }
  }
  return Array.from(targets);
}

/**
 * Broadcasts UDP discovery packets to find AutoLua2 devices on the LAN.
 * Matches BroadcastLocationServer.kt:
 *   request  = "AutoLuaEngine,Where are you?"
 *   response = "AutoLuaKit,I am here!"
 */
export function discoverLanDevices(
  port: number,
  timeoutMs: number = 2500,
  extraTargets: string[] = []
): Promise<DiscoveredDevice[]> {
  return new Promise((resolve) => {
    const found = new Map<string, DiscoveredDevice>();
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let closed = false;

    const finish = () => {
      if (closed) return;
      closed = true;
      try {
        socket.close();
      } catch {
        // ignore
      }
      resolve(Array.from(found.values()));
    };

    const timer = setTimeout(finish, timeoutMs);

    socket.on('error', () => {
      clearTimeout(timer);
      finish();
    });

    socket.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8');
      if (text === DISCOVERY_RESPONSE && rinfo.address && isPlausibleIPv4(rinfo.address) && found.size < 256) {
        found.set(rinfo.address, {
          host: rinfo.address,
          port,
          discoveredAt: Date.now(),
          unverified: true,
        });
      }
    });

    socket.bind(0, '0.0.0.0', () => {
      try {
        socket.setBroadcast(true);
      } catch {
        // Some virtual adapters forbid SO_BROADCAST; still try unicast/extra targets.
      }
      const payload = Buffer.from(DISCOVERY_REQUEST, 'utf8');
      const targets = Array.from(new Set([...getBroadcastTargets(), ...extraTargets]));
      const sendAll = () => {
        if (closed) return;
        for (const target of targets) {
          socket.send(payload, 0, payload.length, port, target, () => {
            // ignore individual interface send errors
          });
        }
      };
      sendAll();
      if (timeoutMs >= 1000) {
        setTimeout(sendAll, 450);
      }
    });
  });
}
