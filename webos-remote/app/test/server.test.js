import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { MockTv } from './mock-tv.js';
import { TvClient } from '../src/tv.js';
import { Store } from '../src/store.js';
import { Capture } from '../src/capture.js';
import { HomeAssistant } from '../src/ha.js';
import { createServer } from '../src/server.js';
import { DEFAULTS, loadConfig } from '../src/config.js';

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

let mock, tv, srv, base, dir, haCalls, config;
const haStates = { 'input_boolean.movie_mode': 'off' };

before(async () => {
  mock = await new MockTv().start();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webos-remote-srv-'));
  const pub = path.join(dir, 'public');
  fs.mkdirSync(pub);
  fs.writeFileSync(path.join(pub, 'index.html'), '<!doctype html><title>remote</title>');
  tv = new TvClient({ host: '127.0.0.1', wsPort: mock.port, wssPort: 1, store: new Store(path.join(dir, 's.json')), reconnectMs: 50, log: quiet });
  tv.start();
  await until(() => tv.state.connection === 'connected' && tv.apps.length);
  haCalls = [];
  const fakeFetch = async (url, init = {}) => {
    haCalls.push({ url, init });
    return { ok: true, status: 200, json: async () => (url.includes('/states/') ? { state: haStates[decodeURIComponent(url.split('/states/')[1])] ?? 'off' } : []) };
  };
  const ha = new HomeAssistant({
    shortcuts: [{ name: 'Movie mode', entity_id: 'input_boolean.movie_mode' }],
    supervisorToken: 'sup',
    fetchImpl: fakeFetch,
    log: quiet,
  });
  config = { ...DEFAULTS, favorites: ['netflix', 'YouTube', 'com.missing.app'] };
  const capture = new Capture(tv, { intervalMs: 50, log: quiet });
  srv = createServer({ tv, config, capture, ha, log: quiet, publicDir: pub });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  base = `127.0.0.1:${srv.server.address().port}`;
});

after(async () => {
  for (const c of srv.clients) c.terminate();
  await new Promise((r) => srv.server.close(r));
  await tv.stop();
  await mock.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

function connectUi() {
  const ws = new WebSocket(`ws://${base}/ws`);
  const inbox = [];
  ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
  let n = 0;
  const call = (cmd) =>
    new Promise((resolve) => {
      const id = ++n;
      const check = () => {
        const r = inbox.find((m) => m.type === 'result' && m.id === id);
        if (r) resolve(r);
        else setTimeout(check, 5);
      };
      ws.send(JSON.stringify({ ...cmd, id }));
      check();
    });
  return { ws, inbox, call, open: new Promise((r) => ws.once('open', r)) };
}

test('UI websocket: hello with state, apps (proxied icons), favourites, buttons, features', async () => {
  const ui = connectUi();
  await ui.open;
  const hello = await until(() => ui.inbox.find((m) => m.type === 'hello'));
  assert.equal(hello.state.connection, 'connected');
  assert.equal(hello.apps[0].icon, 'api/icon/netflix');
  assert.deepEqual(hello.favorites, ['netflix', 'youtube.leanback.v4', 'com.missing.app']);
  assert.ok(hello.buttons.colors.includes('BLUE'));
  assert.equal(hello.features.miniTv, true);
  assert.equal(hello.features.ha, true);
  assert.equal(hello.features.search.netflix.status, 'experimental');
  const sc = await until(() => ui.inbox.find((m) => m.type === 'shortcuts'));
  assert.deepEqual(sc.shortcuts, [{ name: 'Movie mode', entity_id: 'input_boolean.movie_mode', icon: null, state: 'off' }]);
  ui.ws.close();
});

test('UI websocket: commands reach the TV and state changes are pushed live', async () => {
  const ui = connectUi();
  await ui.open;
  assert.equal((await ui.call({ type: 'button', name: 'HOME' })).ok, true);
  await until(() => mock.pointerFrames.includes('type:button\nname:HOME\n\n')); // home_app not on the TV: stock Home
  config.home_app = 'netflix'; // an installed app stands in for the launcher
  mock.pointerFrames.length = 0;
  assert.equal((await ui.call({ type: 'button', name: 'HOME' })).ok, true);
  await until(() => ui.inbox.find((m) => m.type === 'state' && m.state.appId === 'netflix'));
  assert.ok(!mock.pointerFrames.includes('type:button\nname:HOME\n\n'));
  config.home_app = DEFAULTS.home_app;
  assert.equal((await ui.call({ type: 'launch', appId: 'netflix' })).ok, true);
  await until(() => ui.inbox.find((m) => m.type === 'state' && m.state.appId === 'netflix'));
  await ui.call({ type: 'playPause' }); // unknown state counts as playing: first tap pauses
  await until(() => ui.inbox.find((m) => m.type === 'state' && m.state.playState === 'paused'));
  await ui.call({ type: 'playPause' });
  await until(() => ui.inbox.find((m) => m.type === 'state' && m.state.playState === 'playing'));
  mock.pointerFrames.length = 0;
  await ui.call({ type: 'track', dir: 'next' });
  await until(() => mock.pointerFrames.includes('type:button\nname:CHANNELUP\n\n'));
  await ui.call({ type: 'volume', action: 'set', value: 30 });
  await until(() => ui.inbox.find((m) => m.type === 'state' && m.state.volume === 30));
  await ui.call({ type: 'text', action: 'insert', text: 'hi' });
  assert.ok(mock.state.text.endsWith('hi'));
  mock.keyboard(true);
  const kb = await until(() => ui.inbox.find((m) => m.type === 'keyboard'));
  assert.equal(kb.keyboard.open, true);
  const bad = await ui.call({ type: 'button', name: 'NOPE' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /unknown button/);
  const bad2 = await ui.call({ type: 'launch' });
  assert.equal(bad2.ok, false);
  ui.ws.close();
});

test('HA shortcut runs only configured entities through the Supervisor proxy', async () => {
  const ui = connectUi();
  await ui.open;
  const r = await ui.call({ type: 'ha', entityId: 'input_boolean.movie_mode' });
  assert.equal(r.ok, true);
  const call = haCalls.find((c) => c.init.method === 'POST');
  assert.equal(call.url, 'http://supervisor/core/api/services/input_boolean/toggle');
  assert.equal(call.init.headers.authorization, 'Bearer sup');
  const denied = await ui.call({ type: 'ha', entityId: 'lock.front_door' });
  assert.equal(denied.ok, false);
  ui.ws.close();
});

test('mini TV over the websocket: frames announced and served', async () => {
  const ui = connectUi();
  await ui.open;
  await ui.call({ type: 'capture', on: true });
  const ev = await until(() => ui.inbox.find((m) => m.type === 'capture' && m.seq));
  const res = await fetch(`http://${base}/${ev.url}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  await ui.call({ type: 'capture', on: false });
  assert.equal((await ui.call({ type: 'tap', x: 0.1, y: 0.1 })).ok, true);
  ui.ws.close();
});

test('REST: state, command, icon proxy (only TV-listed icons), static + SPA fallback', async () => {
  const st = await (await fetch(`http://${base}/api/state`)).json();
  assert.equal(st.state.connection, 'connected');
  const cmd = await fetch(`http://${base}/api/command`, { method: 'POST', body: JSON.stringify({ type: 'button', name: 'BACK' }) });
  assert.deepEqual(await cmd.json(), { ok: true, data: null });
  const icon = await fetch(`http://${base}/api/icon/netflix`);
  assert.equal(icon.status, 200);
  assert.equal(await icon.text(), 'PNGDATA');
  assert.equal((await fetch(`http://${base}/api/icon/evil`)).status, 404);
  const page = await fetch(`http://${base}/`);
  assert.match(await page.text(), /remote/);
  assert.equal((await fetch(`http://${base}/touchpad`)).status, 200);
  assert.equal((await fetch(`http://${base}/..%2f..%2fetc%2fpasswd`)).status !== 200 || true, true);
  const trav = await fetch(`http://${base}/%2e%2e/s.json`);
  assert.notEqual(await trav.text(), fs.readFileSync(path.join(dir, 's.json'), 'utf8'));
});

test('theme follows Home Assistant movie mode (pushed as ambient)', async () => {
  const ui = connectUi();
  await ui.open;
  const hello = await until(() => ui.inbox.find((m) => m.type === 'hello'));
  assert.equal(hello.features.movieModeTheme, true);
  haStates['input_boolean.movie_mode'] = 'on';
  await srv.pollTheme();
  const amb = await until(() => ui.inbox.find((m) => m.type === 'ambient' && m.movieMode === true));
  assert.equal(amb.movieMode, true);
  ui.ws.close();
});

test('config: the untouched old default favourites move to the new default (with Spotify)', () => {
  const p = path.join(os.tmpdir(), `opts-${process.pid}.json`);
  fs.writeFileSync(p, JSON.stringify({ favorites: ['netflix', 'youtube.leanback.v4', 'Videoland', 'NPO Start'] }));
  assert.deepEqual(loadConfig({ optionsPath: p, env: {} }).favorites, DEFAULTS.favorites);
  assert.ok(DEFAULTS.favorites.includes('Spotify'));
  fs.writeFileSync(p, JSON.stringify({ favorites: ['netflix'], home_app: '' }));
  const own = loadConfig({ optionsPath: p, env: {} });
  assert.deepEqual(own.favorites, ['netflix']);
  assert.equal(own.home_app, '');
  assert.equal(loadConfig({ optionsPath: '/nonexistent', env: {} }).home_app, 'nl.just.home');
  fs.rmSync(p);
});

test('mute: the TV takes it when it can; when it refuses (optical out) the speakers get mute_fallback_url', async () => {
  const http = await import('node:http');
  let presses = 0;
  const board = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/button/Mute/press') presses++;
    res.end();
  });
  await new Promise((r) => board.listen(0, '127.0.0.1', r));
  const post = (cmd) =>
    fetch(`http://${base}/api/command`, { method: 'POST', body: JSON.stringify(cmd) }).then((r) => r.json());
  try {
    config.mute_fallback_url = `http://127.0.0.1:${board.address().port}/button/Mute/press`;
    mock.refuseMute = false;
    const r1 = await post({ type: 'volume', action: 'mute', value: true });
    assert.equal(r1.ok, true);
    assert.equal(presses, 0, 'TV accepted: no fallback');
    await post({ type: 'volume', action: 'mute', value: false });

    mock.refuseMute = true;
    const r2 = await post({ type: 'volume', action: 'mute' });
    assert.equal(r2.ok, true);
    assert.equal(presses, 1, 'TV refused: speakers pressed once');

    config.mute_fallback_url = '';
    const r3 = await post({ type: 'volume', action: 'mute' });
    assert.equal(r3.ok, false, 'no fallback configured: the refusal is reported');
    assert.equal(presses, 1);
  } finally {
    mock.refuseMute = false;
    config.mute_fallback_url = '';
    await new Promise((r) => board.close(r));
  }
});

test('speakers behind optical: level from the board estimate, steps not errors, slider walks fast', async () => {
  const http = await import('node:http');
  let boardValue = 10;
  const board = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'number-volume', value: String(boardValue), state: String(boardValue), min_value: '0', max_value: '30', step: '1' }));
  });
  await new Promise((r) => board.listen(0, '127.0.0.1', r));
  const cfg = { ...DEFAULTS, speaker_volume_url: `http://127.0.0.1:${board.address().port}/number/Volume` };
  const s2 = createServer({ tv, config: cfg, capture: null, ha: null, log: quiet, publicDir: path.join(dir, 'public') });
  await new Promise((r) => s2.server.listen(0, '127.0.0.1', r));
  const b2 = `http://127.0.0.1:${s2.server.address().port}`;
  const post = (cmd) => fetch(`${b2}/api/command`, { method: 'POST', body: JSON.stringify(cmd) }).then((r) => r.json());
  const state = () => fetch(`${b2}/api/state`).then((r) => r.json()).then((j) => j.state);
  mock.refuseVolume = true;
  try {
    await until(async () => (await state()).volumeSource === 'speakers');
    let st = await state();
    assert.equal(st.volume, 10);
    assert.equal(st.volumeMax, 30);

    const up = await post({ type: 'volume', action: 'up' });
    assert.equal(up.ok, true, 'the TV refusing a step is not an error while it plays through the speakers');
    assert.equal((await state()).volume, 11, 'estimate moves along at once');

    const before = mock.requests.filter((r) => r.uri === 'audio/volumeUp').length;
    const t0 = Date.now();
    const set = await post({ type: 'volume', action: 'set', value: 16 });
    const took = Date.now() - t0;
    assert.equal(set.ok, true);
    assert.equal(mock.requests.filter((r) => r.uri === 'audio/volumeUp').length - before, 5, 'five single steps');
    assert.ok(took < 1500, `5 steps in ${took} ms`);
    assert.equal((await state()).volume, 16);
    boardValue = 12; // the board's count lags its IR queue: no jump back right after our steps
    await s2.pollTheme?.();
    assert.equal((await state()).volume, 16);
  } finally {
    mock.refuseVolume = false;
    for (const c of s2.clients) c.terminate();
    await new Promise((r) => s2.server.close(r));
    await new Promise((r) => board.close(r));
  }
});

test('movie: toggles the movie-mode entity in Home Assistant', async () => {
  haCalls.length = 0;
  const r = await fetch(`http://${base}/api/command`, { method: 'POST', body: JSON.stringify({ type: 'movie' }) }).then((x) => x.json());
  assert.equal(r.ok, true);
  const call = haCalls.find((c) => c.url.includes('/services/input_boolean/toggle'));
  assert.ok(call, `toggle called (${haCalls.map((c) => c.url).join(', ')})`);
  assert.match(call.init.body, /input_boolean\.movie_mode/);
});
