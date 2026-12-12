import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { parseQuery, buildResponse, addressFor, lanAddresses, startMdns } from '../src/mdns.js';

function query(name, type, id = 0x1234) {
  const labels = name.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)]));
  const h = Buffer.alloc(12);
  h.writeUInt16BE(id, 0);
  h.writeUInt16BE(1, 4);
  return Buffer.concat([h, ...labels, Buffer.from([0, type >> 8, type & 255, 0, 1])]);
}

const IFACES = {
  lo: [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true }],
  hassio: [{ family: 'IPv4', address: '172.30.32.1', netmask: '255.255.254.0', internal: false }],
  docker0: [{ family: 'IPv4', address: '172.17.0.1', netmask: '255.255.0.0', internal: false }],
  hassio2: [{ family: 'IPv4', address: '172.30.232.1', netmask: '255.255.254.0', internal: false }],
  eth9: [{ family: 'IPv4', address: '172.30.232.1', netmask: '255.255.254.0', internal: false }],
  wlan0: [{ family: 'IPv4', address: '192.168.2.6', netmask: '255.255.255.0', internal: false }],
};

test('mdns: LAN address skips loopback and docker bridges, matches the asker subnet', () => {
  const addrs = lanAddresses(IFACES);
  assert.deepEqual(addrs.map((a) => a.address), ['192.168.2.6']);
  assert.equal(addressFor('192.168.2.50', addrs), '192.168.2.6');
  assert.equal(addressFor('10.0.0.5', addrs), '192.168.2.6'); // fallback: first LAN address
});

test('mdns: answers A for its own name only, case-insensitive', () => {
  const q = parseQuery(query('Remote.local', 1));
  const res = buildResponse(q, 'remote.local', '192.168.2.6');
  assert.ok(res);
  assert.equal(res.readUInt16BE(2), 0x8400);
  assert.equal(res.readUInt16BE(6), 1); // one answer
  assert.ok(res.includes(Buffer.from([192, 168, 2, 6])));
  assert.equal(buildResponse(parseQuery(query('other.local', 1)), 'remote.local', '192.168.2.6'), null);
  assert.equal(parseQuery(res), null, 'responses are not queries');
});

test('mdns: AAAA gets an NSEC (A only), not silence', () => {
  const res = buildResponse(parseQuery(query('remote.local', 28)), 'remote.local', '192.168.2.6');
  assert.ok(res);
  // first answer type = NSEC (47)
  const nameLen = 'remote.local'.length + 2;
  assert.equal(res.readUInt16BE(12 + nameLen), 47);
});

test('mdns: a plain resolver (not port 5353) gets a unicast reply with its id echoed', async () => {
  const port = 15353 + Math.floor(Math.random() * 1000);
  const m = startMdns({ name: 'remote', port, interfaces: IFACES });
  await new Promise((r) => setTimeout(r, 100));
  const client = dgram.createSocket('udp4');
  const got = new Promise((resolve) => client.on('message', (msg) => resolve(msg)));
  client.send(query('remote.local', 1, 0xbeef), port, '127.0.0.1');
  const msg = await Promise.race([got, new Promise((_, rej) => setTimeout(() => rej(new Error('no reply')), 2000))]);
  client.close();
  m.stop();
  assert.equal(msg.readUInt16BE(0), 0xbeef);
  assert.equal(msg.readUInt16BE(4), 1, 'question echoed');
  assert.ok(msg.includes(Buffer.from([192, 168, 2, 6])));
});
