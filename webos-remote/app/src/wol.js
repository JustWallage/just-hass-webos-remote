import dgram from 'node:dgram';
import os from 'node:os';

export function normalizeMac(mac) {
  if (typeof mac !== 'string') return null;
  const hex = mac.replace(/[^0-9a-fA-F]/g, '');
  if (hex.length !== 12) return null;
  return hex.toLowerCase().match(/../g).join(':');
}

export function magicPacket(mac) {
  const norm = normalizeMac(mac);
  if (!norm) throw new Error(`invalid MAC address: ${mac}`);
  const macBytes = Buffer.from(norm.replace(/:/g, ''), 'hex');
  const packet = Buffer.alloc(6 + 16 * 6, 0xff);
  for (let i = 0; i < 16; i++) macBytes.copy(packet, 6 + i * 6);
  return packet;
}

const ipToInt = (ip) => ip.split('.').reduce((n, o) => ((n << 8) | (Number(o) & 255)) >>> 0, 0);
const intToIp = (n) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');

/** Directed broadcast address of an IPv4 interface (e.g. 192.168.1.20/255.255.255.0 -> 192.168.1.255). */
export function subnetBroadcast(address, netmask) {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(address || '') || !/^\d+\.\d+\.\d+\.\d+$/.test(netmask || '')) return null;
  return intToIp((ipToInt(address) | ~ipToInt(netmask)) >>> 0);
}

/**
 * Where to send the magic packet: the configured broadcast (default 255.255.255.255), the subnet
 * broadcast of every LAN interface of the host (the add-on runs with host_network, so these are the
 * Pi's own interfaces; some routers/switches drop 255.255.255.255 but pass the subnet broadcast),
 * and the TV's own address (helps while the router still has its ARP entry).
 */
export function wakeTargets({ broadcast = '255.255.255.255', host, interfaces = os.networkInterfaces() } = {}) {
  const out = [];
  const add = (t) => t && !out.includes(t) && out.push(t);
  add(broadcast);
  for (const list of Object.values(interfaces || {})) {
    for (const i of list || []) {
      if (i.internal || (i.family !== 'IPv4' && i.family !== 4)) continue;
      if (/^169\.254\./.test(i.address)) continue; // link-local
      add(subnetBroadcast(i.address, i.netmask));
    }
  }
  if (host && /^\d+\.\d+\.\d+\.\d+$/.test(host)) add(host);
  return out;
}

/**
 * Send Wake-on-LAN magic packets for one or more MACs to every target, on ports 9 and 7, in a few
 * rounds spread over ~1.5 s (a single UDP packet can get lost). Needs host networking in the add-on.
 * Returns what was sent, for the log and the UI.
 */
export async function wake(macs, { broadcast = '255.255.255.255', host, ports = [9, 7], rounds = 5, intervalMs = 300, interfaces } = {}) {
  const list = [...new Set((Array.isArray(macs) ? macs : [macs]).map(normalizeMac).filter(Boolean))];
  if (!list.length) throw new Error(`invalid MAC address: ${Array.isArray(macs) ? macs.join(', ') : macs}`);
  const packets = list.map(magicPacket);
  const targets = wakeTargets({ broadcast, host, interfaces });
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, () => {
      socket.setBroadcast(true);
      resolve();
    });
  });
  let sent = 0;
  const errors = new Set();
  try {
    for (let r = 0; r < rounds; r++) {
      if (r) await new Promise((res) => setTimeout(res, intervalMs));
      for (const packet of packets) {
        for (const target of targets) {
          for (const port of ports) {
            await new Promise((resolve) =>
              socket.send(packet, port, target, (err) => {
                if (err) errors.add(`${target}: ${err.code || err.message}`);
                else sent++;
                resolve();
              }),
            );
          }
        }
      }
    }
  } finally {
    socket.close();
  }
  if (!sent) throw new Error(`Wake-on-LAN: no packet could be sent (${[...errors].join('; ')})`);
  return { macs: list, targets, ports, rounds, sent, errors: [...errors] };
}
