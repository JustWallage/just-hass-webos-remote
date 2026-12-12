import dgram from 'node:dgram';
import os from 'node:os';

// Minimal mDNS responder: answers "<name>.local" with this machine's LAN IPv4 address, so phones can
// open http://remote.local instead of an IP. Needs host networking (it sits on UDP 5353 next to the
// host's own responder; both get every query because the socket is bound with reuseAddr).
// Only A records: AAAA queries get an NSEC saying "A only", so clients don't wait for IPv6.

const GROUP = '224.0.0.251';
const PORT = 5353;
const TYPE_A = 1;
const TYPE_AAAA = 28;
const TYPE_NSEC = 47;
const TYPE_ANY = 255;
const TTL = 120;

// HA's internal networks: hassio bridge (172.30.x.x, e.g. 172.30.32.0/23 or 172.30.232.0/23), docker0.
const DOCKER_NETS = [/^172\.17\./, /^172\.30\./];
const DOCKER_IFACES = /^(hassio|docker|veth|br-)/;

function ipToInt(ip) {
  return ip.split('.').reduce((n, p) => (n << 8) + Number(p), 0) >>> 0;
}

/** IPv4 interfaces that face the LAN (no loopback, no docker / hassio bridges). */
export function lanAddresses(interfaces = os.networkInterfaces()) {
  const out = [];
  for (const [ifname, list] of Object.entries(interfaces)) {
    if (DOCKER_IFACES.test(ifname)) continue;
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || DOCKER_NETS.some((re) => re.test(a.address))) continue;
      out.push({ address: a.address, netmask: a.netmask });
    }
  }
  return out;
}

/** The address to give someone at `peer`: the interface on the peer's subnet, else the first LAN one. */
export function addressFor(peer, addrs) {
  if (peer && /^\d+\.\d+\.\d+\.\d+$/.test(peer)) {
    const p = ipToInt(peer);
    const hit = addrs.find((a) => (ipToInt(a.address) & ipToInt(a.netmask)) === (p & ipToInt(a.netmask)));
    if (hit) return hit.address;
  }
  return addrs[0]?.address || null;
}

function encodeName(name) {
  const parts = name.split('.').filter(Boolean);
  const bufs = parts.map((p) => {
    const b = Buffer.from(p, 'utf8');
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  return Buffer.concat([...bufs, Buffer.from([0])]);
}

/** Read a (possibly compressed) name at `off`; returns [name, offset after it]. */
function readName(buf, off) {
  const labels = [];
  let end = -1;
  for (let jumps = 0; jumps < 20; jumps++) {
    if (off >= buf.length) throw new Error('name past end');
    const len = buf[off];
    if (len === 0) {
      if (end < 0) end = off + 1;
      return [labels.join('.'), end];
    }
    if ((len & 0xc0) === 0xc0) {
      if (end < 0) end = off + 2;
      off = ((len & 0x3f) << 8) | buf[off + 1];
      continue;
    }
    labels.push(buf.toString('utf8', off + 1, off + 1 + len));
    off += 1 + len;
  }
  throw new Error('name loop');
}

/** Parse the questions of a DNS message; null for responses or junk. */
export function parseQuery(buf) {
  if (buf.length < 12) return null;
  const flags = buf.readUInt16BE(2);
  if (flags & 0x8000) return null; // a response, not a query
  const qd = buf.readUInt16BE(4);
  const questions = [];
  let off = 12;
  try {
    for (let i = 0; i < qd; i++) {
      const [name, next] = readName(buf, off);
      const type = buf.readUInt16BE(next);
      const cls = buf.readUInt16BE(next + 2);
      questions.push({ name, type, unicast: !!(cls & 0x8000) });
      off = next + 4;
    }
  } catch {
    return null;
  }
  return { id: buf.readUInt16BE(0), questions };
}

function record(name, type, cls, ttl, rdata) {
  const head = Buffer.alloc(10);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(cls, 2);
  head.writeUInt32BE(ttl, 4);
  head.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([encodeName(name), head, rdata]);
}

const aRecord = (name, ip, cls, ttl) => record(name, TYPE_A, cls, ttl, Buffer.from(ip.split('.').map(Number)));
// NSEC with only type A in the bitmap (window 0, 1 byte, bit for type 1 = 0x40): "no AAAA here".
const nsecRecord = (name, cls, ttl) => record(name, TYPE_NSEC, cls, ttl, Buffer.concat([encodeName(name), Buffer.from([0, 1, 0x40])]));

/**
 * Build the answer to `query` for `host` (e.g. "remote.local") at `ip`, or null when it's not ours.
 * legacy = the asker isn't a full mDNS responder (source port not 5353): echo id + question, no
 * cache-flush bit, short TTL (RFC 6762 section 6.7).
 */
export function buildResponse(query, host, ip, { legacy = false } = {}) {
  const want = host.toLowerCase();
  const ours = query.questions.filter((q) => q.name.toLowerCase() === want);
  const asksA = ours.some((q) => q.type === TYPE_A || q.type === TYPE_ANY);
  const asksAAAA = ours.some((q) => q.type === TYPE_AAAA);
  if (!asksA && !asksAAAA) return null;
  const cls = legacy ? 1 : 0x8001;
  const ttl = legacy ? 10 : TTL;
  const answers = [];
  const extra = [];
  if (asksA) {
    answers.push(aRecord(host, ip, cls, ttl));
    extra.push(nsecRecord(host, cls, ttl));
  } else {
    answers.push(nsecRecord(host, cls, ttl));
    extra.push(aRecord(host, ip, cls, ttl));
  }
  const header = Buffer.alloc(12);
  header.writeUInt16BE(legacy ? query.id : 0, 0);
  header.writeUInt16BE(0x8400, 2); // response, authoritative
  const qs = legacy ? ours.map((q) => Buffer.concat([encodeName(q.name), Buffer.from([q.type >> 8, q.type & 255, 0, 1])])) : [];
  header.writeUInt16BE(qs.length, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(extra.length, 10);
  return Buffer.concat([header, ...qs, ...answers, ...extra]);
}

/** Unsolicited announcement of host -> ip (sent at start so caches learn it right away). */
export function buildAnnouncement(host, ip) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(1, 6);
  return Buffer.concat([header, aRecord(host, ip, 0x8001, TTL)]);
}

/**
 * Start answering for `<name>.local`. Returns { host, stop() }. `port` is only for tests.
 */
export function startMdns({ name, log, port = PORT, interfaces } = {}) {
  const host = `${String(name).replace(/\.local\.?$/i, '').toLowerCase()}.local`;
  const addrs = () => lanAddresses(interfaces);
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  let stopped = false;

  const reply = (buf, address, toPort) => {
    socket.send(buf, toPort, address, (err) => err && log?.debug(`mdns send to ${address}: ${err.message}`));
  };

  socket.on('message', (msg, rinfo) => {
    const q = parseQuery(msg);
    if (!q) return;
    const ip = addressFor(rinfo.address, addrs());
    if (!ip) return;
    const legacy = rinfo.port !== port;
    const res = buildResponse(q, host, ip, { legacy });
    if (!res) return;
    log?.debug(`mdns: ${host} -> ${ip} for ${rinfo.address}:${rinfo.port}`);
    if (legacy || q.questions.some((x) => x.unicast)) reply(res, rinfo.address, rinfo.port);
    else reply(res, GROUP, port);
  });
  socket.on('error', (err) => {
    log?.warn(`mdns: ${err.message} (${host} won't resolve; use the IP address)`);
    try {
      socket.close();
    } catch {
      /* closed */
    }
  });

  socket.bind(port, () => {
    for (const a of addrs()) {
      try {
        socket.addMembership(GROUP, a.address);
      } catch (err) {
        log?.debug(`mdns: join on ${a.address}: ${err.message}`);
      }
    }
    try {
      socket.setMulticastTTL(255);
    } catch {
      /* not fatal */
    }
    const announce = () => {
      if (stopped) return;
      for (const a of addrs()) {
        try {
          socket.setMulticastInterface(a.address);
          reply(buildAnnouncement(host, a.address), GROUP, port);
        } catch {
          /* interface gone */
        }
      }
    };
    announce();
    setTimeout(announce, 1000).unref();
    const list = addrs().map((a) => a.address).join(', ');
    log?.info(`mdns: answering ${host} (${list || 'no LAN address yet'})`);
  });

  return {
    host,
    stop() {
      stopped = true;
      try {
        socket.close();
      } catch {
        /* closed */
      }
    },
  };
}
