import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dgram from 'node:dgram';
import { MockTv } from './mock-tv.js';
import { TvClient } from '../src/tv.js';
import { Store } from '../src/store.js';
import { runSearch } from '../src/search.js';
import { Capture } from '../src/capture.js';
import { magicPacket, normalizeMac, subnetBroadcast, wake, wakeTargets } from '../src/wol.js';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('condition not met in time');
};

let mock, dir, store, tv;

function client(extra = {}) {
  return new TvClient({
    host: '127.0.0.1',
    wsPort: mock.port,
    wssPort: 1, // nothing listens: exercises the wss -> ws fallback
    store,
    reconnectMs: 50,
    fastReconnectMs: 20,
    connectTimeoutMs: 500,
    heartbeatMs: 100,
    offHoldMs: 150,
    probeMinMs: 0,
    readArp: () => null,
    log: quiet,
    ...extra,
  });
}

beforeEach(async () => {
  mock = await new MockTv().start();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webos-remote-'));
  store = new Store(path.join(dir, 'state.json'));
});

afterEach(async () => {
  await tv?.stop();
  tv = null;
  await mock.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('pairs on first connect, stores the client key, reuses it without a prompt', async () => {
  let prompts = 0;
  mock.on('prompt', () => prompts++);
  tv = client();
  const states = [];
  tv.on('state', (s) => states.push(s.connection));
  tv.start();
  await until(() => tv.state.connection === 'connected');
  assert.ok(states.includes('pairing'), 'went through the pairing state');
  assert.equal(prompts, 1);
  assert.equal(store.get('clientKey'), 'mock-client-key-123');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(saved.clientKey, 'mock-client-key-123');
  assert.equal(saved.preferWss, false, 'remembers that plain ws worked');

  await tv.stop();
  tv = client();
  tv.start();
  await until(() => tv.state.connection === 'connected');
  assert.equal(prompts, 1, 'no second prompt');
  assert.equal(mock.registrations.at(-1).key, 'mock-client-key-123');
});

test('falls back to the basic manifest when the TV refuses the extended one', async () => {
  await mock.stop();
  mock = await new MockTv({ rejectExtended: true }).start();
  tv = client();
  tv.start();
  await until(() => tv.state.connection === 'connected');
  assert.equal(store.get('extendedManifest'), false);
  assert.ok(mock.registrations[0].permissions > mock.registrations.at(-1).permissions);
});

test('reports a refused pairing and stays disconnected', async () => {
  await mock.stop();
  mock = await new MockTv({ autoAccept: false }).start();
  mock.on('prompt', () => {
    // user presses "Deny"
    setTimeout(() => {
      for (const c of mock.wss.clients) c.send(JSON.stringify({ type: 'error', id: 'register_0', error: '403 User denied access' }));
    }, 10);
  });
  tv = client({ reconnectMs: 10000 });
  tv.start();
  await until(() => tv.state.pairingError);
  assert.match(tv.state.pairingError, /denied/);
  assert.equal(tv.state.connection, 'disconnected');
});

test('reads TV info, MAC, apps, inputs and live status', async () => {
  tv = client();
  const appsEvt = new Promise((r) => tv.once('apps', r));
  tv.start();
  await until(() => tv.state.connection === 'connected');
  await appsEvt;
  await until(() => tv.state.mac && tv.state.volume !== null && tv.inputs.length);
  assert.equal(tv.state.mac, 'a8:23:fe:01:02:03', 'wired MAC preferred');
  assert.equal(store.get('mac'), 'a8:23:fe:01:02:03');
  assert.equal(tv.state.tv.model, 'OLED48CX6LB');
  assert.equal(tv.state.volume, 12);
  assert.equal(tv.state.muted, false);
  assert.equal(tv.state.power, 'on');
  assert.deepEqual(tv.apps.map((a) => a.id).slice(0, 2), ['netflix', 'youtube.leanback.v4']);
  assert.equal(tv.inputs[0].id, 'HDMI_1');

  // pushed updates: app switch, play state, volume
  await tv.launch('netflix');
  await until(() => tv.state.appId === 'netflix');
  assert.equal(tv.state.appTitle, 'Netflix');
  assert.equal(tv.state.appKind, 'app');
  await tv.media('play');
  await until(() => tv.state.playState === 'playing');
  await tv.media('pause');
  await until(() => tv.state.playState === 'paused');
  await tv.volumeUp();
  await until(() => tv.state.volume === 13);
  await tv.setMute(true);
  await until(() => tv.state.muted === true);
  mock.push('com.webos.service.tvpower/power/getPowerState', { state: 'Screen Off' });
  await until(() => tv.state.power === 'screen_off');
});

test('buttons, touchpad and scroll go over the pointer socket', async () => {
  tv = client();
  tv.start();
  await until(() => tv.state.connection === 'connected');
  await tv.button('UP');
  await tv.button('5');
  await tv.button('RED');
  await tv.button('QMENU');
  await tv.move(10.4, -3);
  await tv.move(1, 1, true);
  await tv.click();
  await tv.scroll(0, 5);
  await until(() => mock.pointerFrames.length >= 8);
  assert.deepEqual(mock.pointerFrames, [
    'type:button\nname:UP\n\n',
    'type:button\nname:5\n\n',
    'type:button\nname:RED\n\n',
    'type:button\nname:QMENU\n\n',
    'type:move\ndx:10\ndy:-3\ndown:0\n\n',
    'type:move\ndx:1\ndy:1\ndown:1\n\n',
    'type:click\n\n',
    'type:scroll\ndx:0\ndy:5\n\n',
  ]);
  await assert.rejects(tv.button('SELF_DESTRUCT'), /unknown button/);
});

test('keyboard: IME focus event opens/closes, text goes via insertText/delete/enter', async () => {
  tv = client();
  tv.start();
  await until(() => tv.state.connection === 'connected');
  await until(() => mock.subs.has('com.webos.service.ime/registerRemoteKeyboard'));
  const opened = new Promise((r) => tv.once('keyboard', r));
  mock.keyboard(true);
  assert.deepEqual(await opened, { open: true, contentType: 'text', hidden: false });
  assert.equal(tv.state.keyboard.open, true);
  await tv.insertText('The Matr');
  await tv.insertText('ix!');
  await tv.deleteCharacters(1);
  await tv.sendEnter();
  assert.equal(mock.state.text, 'The Matrix');
  const ins = mock.requests.find((r) => r.uri === 'com.webos.service.ime/insertText');
  assert.equal(ins.payload.replace, false, 'replace is a boolean');
  mock.keyboard(false);
  await until(() => tv.state.keyboard.open === false);
});

test('TV going away flips state to off and it reconnects when back', async () => {
  tv = client();
  tv.start();
  await until(() => tv.state.connection === 'connected');
  await tv.powerOff();
  await until(() => tv.state.connection !== 'connected');
  assert.equal(tv.state.power, 'off');
  await until(() => tv.state.connection === 'connected', 3000); // mock accepts again
});

test('power off counts even when the TV never answers, and holds off reconnecting', async () => {
  mock.silentTurnOff = true;
  tv = client({ offHoldMs: 400, requestTimeoutMs: 300 });
  tv.start();
  await until(() => tv.state.connection === 'connected');
  const t0 = Date.now();
  await tv.powerOff();
  assert.equal(tv.state.power, 'off');
  assert.equal(tv.state.connection, 'disconnected');
  await until(() => tv.state.connection === 'connected', 3000);
  assert.ok(Date.now() - t0 >= 400, 'no reconnect while the TV is shutting down');
});

test('a TV that stops answering (asleep, no FIN) is marked off and presses are refused, not queued', async () => {
  tv = client();
  tv.start();
  await until(() => tv.state.connection === 'connected' && tv.pointer);
  mock.offline = true; // refuse reconnects
  mock.main._socket.pause(); // TV frozen: no pongs, no replies
  await until(() => tv.state.connection === 'disconnected', 1000);
  assert.equal(tv.state.power, 'off');
  await assert.rejects(tv.button('HOME'), /not (connected|responding)/);
  const before = mock.pointerFrames.length;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(mock.pointerFrames.length, before, 'nothing reached the TV later');
});

test('presses between the last pong and detection are refused', async () => {
  tv = client({ heartbeatMs: 10000 });
  tv.start();
  await until(() => tv.state.connection === 'connected' && tv.pointer);
  await tv.button('HOME');
  tv.lastPong = Date.now() - 20000; // heard nothing for a long time
  await assert.rejects(tv.button('HOME'), /not responding/);
  await assert.rejects(tv.volumeUp(), /not responding/);
});

test('a TV in standby that still accepts connections stays off', async () => {
  mock.state.power = 'Active Standby';
  tv = client();
  tv.start();
  await new Promise((r) => setTimeout(r, 400));
  assert.notEqual(tv.state.connection, 'connected');
  assert.notEqual(tv.state.power, 'on');
  mock.state.power = 'Active'; // switched on with the Magic Remote
  await until(() => tv.state.connection === 'connected' && tv.state.power === 'on');
});

test('power state "Request Suspend" (Magic Remote off) drops the connection at once', async () => {
  tv = client({ offHoldMs: 5000 });
  tv.start();
  await until(() => tv.state.connection === 'connected');
  await until(() => mock.subs.has('com.webos.service.tvpower/power/getPowerState'));
  mock.push('com.webos.service.tvpower/power/getPowerState', { state: 'Active', processing: 'Request Suspend' });
  await until(() => tv.state.connection === 'disconnected');
  assert.equal(tv.state.power, 'off');
});

test('probe from the off screen connects at once instead of waiting for the slow poll', async () => {
  mock.offline = true;
  tv = client({ reconnectMs: 60000 });
  tv.start();
  await new Promise((r) => setTimeout(r, 100));
  assert.notEqual(tv.state.connection, 'connected');
  mock.offline = false;
  tv.probe();
  await until(() => tv.state.connection === 'connected', 1000);
});

test('power on sends Wake-on-LAN magic packets to the known MAC', async () => {
  const rx = dgram.createSocket('udp4');
  await new Promise((r) => rx.bind(0, '127.0.0.1', r));
  const port = rx.address().port;
  const got = [];
  rx.on('message', (m) => got.push(m));
  const res = await wake(['A8-23-FE-01-02-03', 'a8:23:fe:01:02:04'], { broadcast: '127.0.0.1', ports: [port], interfaces: {}, rounds: 2, intervalMs: 5 });
  await until(() => got.length >= 4);
  rx.close();
  assert.deepEqual(got[0], magicPacket('a8:23:fe:01:02:03'));
  assert.deepEqual(got[1], magicPacket('a8:23:fe:01:02:04'));
  assert.equal(got[0].length, 102);
  assert.equal(res.sent, 4);
  assert.equal(normalizeMac('nonsense'), null);

  // targets: the configured broadcast + each LAN interface's subnet broadcast + the TV itself
  assert.equal(subnetBroadcast('192.168.1.20', '255.255.255.0'), '192.168.1.255');
  assert.equal(subnetBroadcast('10.0.5.3', '255.255.0.0'), '10.0.255.255');
  const ifs = {
    lo: [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true }],
    end0: [
      { family: 'IPv4', address: '192.168.1.20', netmask: '255.255.255.0', internal: false },
      { family: 'IPv6', address: 'fe80::1', netmask: 'ffff::', internal: false },
    ],
  };
  assert.deepEqual(wakeTargets({ host: '192.168.1.50', interfaces: ifs }), ['255.255.255.255', '192.168.1.255', '192.168.1.50']);

  tv = client();
  tv.state.mac = null;
  await assert.rejects(tv.powerOn(), /MAC unknown/);
});

test('power on: MAC of the interface the TV uses, all known MACs woken, reconnect', async () => {
  mock.connInfo = {
    wiredInfo: { state: 'disconnected', macAddress: 'a8:23:fe:01:02:03' },
    wifiInfo: { state: 'connected', ipAddress: '127.0.0.1', macAddress: 'a8:23:fe:01:02:04' },
  };
  try {
    const calls = [];
    const wakeFake = async (macs, opts) => {
      calls.push({ macs, opts });
      return { macs, targets: [opts.broadcast], ports: [9, 7], rounds: 5, sent: 10, errors: [] };
    };
    tv = client({ wake: wakeFake });
    tv.start();
    await until(() => tv.state.macSource === 'wifi');
    assert.equal(tv.state.mac, 'a8:23:fe:01:02:04', 'Wi-Fi MAC: the TV is on Wi-Fi');
    tv.closeSockets();
    tv.state.connection = 'disconnected';
    tv.state.power = 'off';
    const r = await tv.powerOn();
    assert.equal(r.method, 'wol');
    assert.deepEqual(calls[0].macs, ['a8:23:fe:01:02:04', 'a8:23:fe:01:02:03'], 'active MAC first, the other one too');
    assert.equal(calls[0].opts.host, '127.0.0.1');
  } finally {
    mock.connInfo = null;
  }
});

test('MAC from the ARP table wins over what the TV reports', async () => {
  tv = client({ readArp: (ip) => (ip === '127.0.0.1' ? 'F8:B9:5A:21:4A:B4' : null) });
  tv.start();
  await until(() => tv.state.mac === 'f8:b9:5a:21:4a:b4');
  assert.equal(tv.state.macSource, 'network');
  assert.ok(tv.knownMacs.has('a8:23:fe:01:02:03'), 'reported MACs still woken too');
});

test('power on: tv_mac option wins over detection', async () => {
  tv = client({ mac: 'AA-BB-CC-DD-EE-FF' });
  tv.start();
  await until(() => tv.state.tv);
  assert.equal(tv.state.mac, 'aa:bb:cc:dd:ee:ff');
  assert.equal(tv.state.macSource, 'option');
});

test('play/pause toggles from our own last command when the app reports no state (Spotify)', async () => {
  mock.silentMedia = true;
  try {
    tv = client();
    tv.start();
    await until(() => tv.state.connection === 'connected');
    await tv.launch('spotify-beehive');
    await until(() => tv.state.appId === 'spotify-beehive');
    assert.equal(tv.state.playState, null);
    await tv.playPause();
    assert.equal(mock.requests.at(-1).uri, 'media.controls/pause');
    assert.equal(tv.state.playState, 'paused');
    assert.equal(tv.state.playStateAssumed, true);
    await tv.playPause();
    assert.equal(mock.requests.at(-1).uri, 'media.controls/play');
    assert.equal(tv.state.playState, 'playing');
    await tv.playPause();
    assert.equal(mock.requests.at(-1).uri, 'media.controls/pause');
    // next/previous: channel keys by default, seek only when asked
    mock.pointerFrames.length = 0;
    await tv.track('next');
    await tv.track('prev');
    await until(() => mock.pointerFrames.length >= 2);
    assert.deepEqual(mock.pointerFrames.slice(0, 2), ['type:button\nname:CHANNELUP\n\n', 'type:button\nname:CHANNELDOWN\n\n']);
    await tv.track('next', 'seek');
    assert.equal(mock.requests.at(-1).uri, 'media.controls/fastForward');
    // another app: assumption dropped
    await tv.launch('netflix');
    await until(() => tv.state.appId === 'netflix');
    assert.equal(tv.state.playState, null);
    assert.equal(tv.state.playStateAssumed, false);
  } finally {
    mock.silentMedia = false;
  }
});

test('search: YouTube via launch params, Netflix via key macro, others via SEARCH key', async () => {
  tv = client();
  tv.start();
  await until(() => tv.state.connection === 'connected');
  await until(() => tv.appTitles.size > 0);
  const yt = await runSearch(tv, { appId: 'youtube.leanback.v4', query: 'lofi' });
  assert.equal(yt.kind, 'launch');
  const launch = mock.requests.filter((r) => r.uri === 'system.launcher/launch').at(-1);
  assert.deepEqual(launch.payload, { id: 'youtube.leanback.v4', params: { contentTarget: 'https://www.youtube.com/tv#/search?q=lofi' } });
  await runSearch(tv, { appId: 'youtube.leanback.v4' });
  assert.equal(mock.requests.filter((r) => r.uri === 'system.launcher/launch').at(-1).payload.params.contentTarget, 'https://www.youtube.com/tv#/search');

  mock.pointerFrames.length = 0;
  const nf = await runSearch(tv, { appId: 'netflix', sleep: async () => {} });
  assert.equal(nf.kind, 'macro');
  assert.equal(nf.status, 'experimental');
  await until(() => mock.pointerFrames.at(-1) === 'type:button\nname:ENTER\n\n');
  assert.equal(mock.requests.filter((r) => r.uri === 'system.launcher/launch').at(-1).payload.id, 'netflix');
  assert.ok(!mock.pointerFrames.includes('type:button\nname:BACK\n\n'), 'fresh launch: no BACK');
  // Netflix already open (e.g. a title playing): leave the player with BACK before the menu keys
  await until(() => tv.state.appId === 'netflix');
  mock.pointerFrames.length = 0;
  await runSearch(tv, { appId: 'netflix', sleep: async () => {} });
  await until(() => mock.pointerFrames.at(-1) === 'type:button\nname:ENTER\n\n');
  const names = mock.pointerFrames.map((f) => f.match(/name:(\w+)/)?.[1]);
  assert.deepEqual(names.slice(0, 3), ['BACK', 'LEFT', 'LEFT']);

  const other = await runSearch(tv, { appId: 'com.example.app' });
  assert.equal(other.kind, 'global');
  await until(() => mock.pointerFrames.at(-1) === 'type:button\nname:SEARCH\n\n');
});

test('mini TV: capture loop fetches frames; tap maps to corner reset + moves + click', async () => {
  tv = client();
  tv.start();
  await until(() => tv.state.connection === 'connected');
  const cap = new Capture(tv, { intervalMs: 50, log: quiet });
  const frame = new Promise((r) => cap.once('frame', r));
  cap.watch('a');
  const f = await frame;
  cap.unwatch('a');
  assert.equal(f.seq, 1);
  assert.equal(cap.supported, true);
  assert.deepEqual([...cap.frame.buf], [0xff, 0xd8, 0xff, 0xd9]);

  mock.pointerFrames.length = 0;
  await tv.tapAt(0.5, 0.25, { width: 100, height: 100, step: 10 });
  await until(() => mock.pointerFrames.at(-1) === 'type:click\n\n');
  const moves = mock.pointerFrames.filter((x) => x.startsWith('type:move')).map((x) => x.match(/dx:(-?\d+)\ndy:(-?\d+)/).slice(1).map(Number));
  const reset = moves.filter(([dx, dy]) => dx < 0 && dy < 0);
  assert.ok(reset.length >= 20, 'parks the pointer in the corner first');
  const fwd = moves.filter(([dx, dy]) => dx >= 0 && dy >= 0);
  assert.deepEqual(fwd.reduce(([a, b], [x, y]) => [a + x, b + y], [0, 0]), [50, 25]);
  assert.ok(fwd.every(([dx, dy]) => dx <= 10 && dy <= 10), 'small steps');
});

test('capture marks itself unsupported when the TV refuses', async () => {
  const fakeTv = { connected: true, screenshot: async () => Promise.reject(new Error('404 no such service')) };
  const cap = new Capture(fakeTv, { intervalMs: 20, log: quiet });
  const err = new Promise((r) => cap.once('error-state', r));
  cap.watch('x');
  const e = await err;
  cap.unwatch('x');
  assert.equal(e.supported, false);
  assert.match(e.error, /404/);
});
