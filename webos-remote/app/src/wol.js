import dgram from 'node:dgram';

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

/**
 * Send Wake-on-LAN magic packets: a few rounds to the broadcast address (and the TV's own address,
 * which helps when the router still has its ARP entry). Needs host networking in the add-on.
 */
export async function wake(mac, { broadcast = '255.255.255.255', host, port = 9, rounds = 3, intervalMs = 100 } = {}) {
  const packet = magicPacket(mac);
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, () => {
      socket.setBroadcast(true);
      resolve();
    });
  });
  const targets = [broadcast, ...(host ? [host] : [])];
  try {
    for (let r = 0; r < rounds; r++) {
      if (r) await new Promise((res) => setTimeout(res, intervalMs));
      for (const target of targets) {
        await new Promise((resolve) => socket.send(packet, port, target, () => resolve()));
      }
    }
  } finally {
    socket.close();
  }
}
