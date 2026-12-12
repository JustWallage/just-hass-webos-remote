import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { BUTTON_GROUPS } from './buttons.js';
import { runSearch, searchInfo } from './search.js';
import { tvGet } from './http-get.js';
import { log as defaultLog } from './log.js';
import { SpeakerVolume } from './speaker.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/**
 * HTTP + WebSocket server for the phone UI.
 *
 * WebSocket /ws, JSON both ways. Client -> server: a command (see `handle`), optionally with
 * `id`; the server answers {type:'result', id, ok, data?|error?}. Server -> client pushes:
 * hello (everything at once), state, apps, inputs, keyboard, capture, shortcuts.
 * The same commands work as POST /api/command (JSON body) for scripts and quick testing.
 */
export function createServer({ tv, config, capture, ha, log = defaultLog, publicDir = PUBLIC_DIR, iconGet = tvGet, speaker: speakerIn, stepMs = 60 }) {
  const clients = new Set();
  // Speakers behind optical out: volume level from the IR board's estimate (see speaker.js).
  const speaker =
    speakerIn ||
    new SpeakerVolume({ url: config.speaker_volume_url, output: config.speaker_volume_output || 'external_optical', tv, log });
  speaker.start(() => clients.size > 0);
  /** TV state for the phones, with the volume of whatever the TV plays through (and its scale). */
  const stateOut = () =>
    speaker.active()
      ? { ...tv.state, volume: speaker.value, volumeMax: speaker.max ?? 100, volumeSource: 'speakers' }
      : { ...tv.state, volumeMax: 100, volumeSource: 'tv' };
  let nextClient = 1;

  // favourites may be app ids or app titles ('NPO Start'); resolve to installed app ids
  const favorites = () =>
    (config.favorites || []).map((f) => {
      const key = String(f).toLowerCase();
      const hit = tv.apps.find((a) => a.id === f) || tv.apps.find((a) => (a.title || '').toLowerCase() === key);
      return hit ? hit.id : f;
    });
  // Home opens our own launcher (home_app) when the TV has it; otherwise, or if launching fails, the stock Home key.
  async function home() {
    const id = config.home_app;
    // listApps (appTitles) also has apps hidden from the launch bar; unknown list = just try.
    const known = tv.apps?.length ? tv.apps.some((a) => a.id === id) || !!tv.appTitles?.has(id) : true;
    if (id && known) {
      try {
        return await tv.launch(id);
      } catch (e) {
        log.warn?.(`home_app ${id} failed to launch (${e.message}); using the stock Home key`);
      }
    }
    return tv.button('HOME');
  }
  // Theme follows Home Assistant's movie mode (dark when on); polled because it's one entity.
  let movieMode = null;
  const themeEntity = config.theme_entity;
  async function pollTheme() {
    if (!ha?.available || !themeEntity) return;
    try {
      const st = await ha.state(themeEntity);
      const next = st === 'on';
      if (next !== movieMode) {
        movieMode = next;
        broadcast({ type: 'ambient', movieMode });
      }
    } catch (err) {
      log.debug(`theme entity: ${err.message}`);
    }
  }
  const themeTimer = ha?.available && themeEntity ? setInterval(pollTheme, config.theme_poll_ms || 5000) : null;
  themeTimer?.unref();
  pollTheme();

  // Mute goes to the TV first. With sound out over optical the TV refuses it and, unlike volume
  // up/down, doesn't report the attempt to anything on the TV, so then the add-on presses mute on the
  // speakers itself (option mute_fallback_url, e.g. the Sharp IR board's Mute button). With TV
  // speakers the TV accepts it and the fallback isn't used.
  // Volume always goes to the TV, so it follows whatever the TV plays through. With the speakers
  // behind optical the TV refuses the step (its volume daemon still passes it on to them): that
  // refusal is expected, not an error, and the speakers' estimate moves along at once.
  const refused = (err) => /Invalid volume|not allowed/i.test(err.message);
  async function volumeStep(d) {
    const ext = speaker.active();
    try {
      const r = await (d > 0 ? tv.volumeUp() : tv.volumeDown());
      if (ext) speaker.local(speaker.value + d);
      return r;
    } catch (err) {
      if (!ext || !refused(err)) throw err;
      speaker.local(speaker.value + d);
      return { speakers: true };
    }
  }
  // Slider on the speakers: walk to the target one step at a time, as fast as the chain takes them
  // (TV -> its daemon -> IR board, which queues them). A new target while walking just moves the goal.
  let stepTarget = null;
  let stepping = false;
  async function stepTo(value) {
    if (!Number.isFinite(value)) throw new Error('volume value missing');
    stepTarget = Math.max(0, Math.min(speaker.max ?? 100, Math.round(value)));
    if (stepping) return { queued: true };
    stepping = true;
    let cur = speaker.value;
    try {
      while (cur !== stepTarget) {
        const d = stepTarget > cur ? 1 : -1;
        await (d > 0 ? tv.volumeUp() : tv.volumeDown()).catch((err) => {
          if (!refused(err)) throw err;
        });
        cur += d;
        speaker.local(cur, { pendingSteps: Math.abs(stepTarget - cur) + 1 });
        if (cur !== stepTarget) await new Promise((r) => setTimeout(r, stepMs));
      }
      return { volume: cur };
    } finally {
      stepping = false;
    }
  }

  // Movie mode (Home Assistant input_boolean): the phone's Movie button and the remote's yellow key.
  const movieEntity = config.movie_mode_entity || config.theme_entity;
  async function movie(on) {
    if (!ha?.available || !movieEntity) throw new Error('Movie mode needs Home Assistant (movie_mode_entity)');
    const domain = movieEntity.split('.')[0];
    // A script (e.g. one that also brings the normal lights back) is just run; anything else toggles.
    const service = domain === 'script' ? 'turn_on' : on === undefined ? 'toggle' : on ? 'turn_on' : 'turn_off';
    await ha.call(`/services/${domain}/${service}`, { method: 'POST', body: JSON.stringify({ entity_id: movieEntity }) });
    setTimeout(pollTheme, 300);
    return { entity: movieEntity, service };
  }

  async function mute(value) {
    try {
      return await tv.setMute(value === undefined ? !tv.state.muted : !!value);
    } catch (err) {
      const url = config.mute_fallback_url;
      if (!url || !/muteVolume|not allowed/i.test(err.message)) throw err;
      const r = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(3000) }).catch((e) => {
        throw new Error(`The TV refused mute and the speakers didn't answer (${e.message})`);
      });
      if (!r.ok) throw new Error(`The TV refused mute and the speakers answered HTTP ${r.status}`);
      log.debug(`mute: TV refused (${err.message}); pressed ${url}`);
      return { fallback: true };
    }
  }

  const features = () => ({
    miniTv: !!capture,
    volumeSlider: config.volume_control === 'slider',
    ha: !!ha?.enabled,
    movieModeTheme: !!(ha?.available && themeEntity),
    movieMode: !!(ha?.available && movieEntity),
    search: searchInfo(),
  });

  const appsPayload = () =>
    tv.apps.map((a) => ({ id: a.id, title: a.title, icon: a.icon ? `api/icon/${encodeURIComponent(a.id)}` : null }));

  const send = (ws, msg) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
  };
  const broadcast = (msg) => {
    const data = JSON.stringify(msg);
    for (const c of clients) if (c.readyState === 1) c.send(data);
  };

  tv.on('state', () => broadcast({ type: 'state', state: stateOut() }));
  speaker.on('change', () => broadcast({ type: 'state', state: stateOut() }));
  tv.on('apps', () => broadcast({ type: 'apps', apps: appsPayload(), favorites: favorites() }));
  tv.on('inputs', (inputs) => broadcast({ type: 'inputs', inputs }));
  tv.on('keyboard', (keyboard) => broadcast({ type: 'keyboard', keyboard }));
  capture?.on('frame', (f) => {
    for (const c of clients) if (c.watchingCapture) send(c, { type: 'capture', supported: true, ...f, url: `api/capture.jpg?seq=${f.seq}` });
  });
  capture?.on('error-state', (e) => {
    for (const c of clients) if (c.watchingCapture) send(c, { type: 'capture', ...e });
  });

  async function handle(cmd, client) {
    const c = cmd || {};
    switch (c.type) {
      case 'button':
        if (c.name === 'HOME') return home();
        return tv.button(c.name);
      case 'move':
        return tv.move(Number(c.dx) || 0, Number(c.dy) || 0, !!c.drag);
      case 'click':
        return tv.click();
      case 'scroll':
        return tv.scroll(Number(c.dx) || 0, Number(c.dy) || 0);
      case 'volume':
        if (c.action === 'up' || c.action === 'down') return volumeStep(c.action === 'up' ? 1 : -1);
        if (c.action === 'set') return speaker.active() ? stepTo(Number(c.value)) : tv.setVolume(Number(c.value));
        if (c.action === 'mute') return mute(c.value);
        throw new Error(`unknown volume action: ${c.action}`);
      case 'media':
        return tv.media(c.action);
      case 'playPause':
        return tv.playPause();
      case 'track':
        return tv.track(c.dir, config.track_skip || 'channel');
      case 'launch':
        if (typeof c.appId !== 'string' || !c.appId) throw new Error('appId required');
        return tv.launch(c.appId, { contentId: c.contentId, params: c.params });
      case 'input':
        return tv.switchInput(c.inputId);
      case 'text':
        if (c.action === 'insert') return tv.insertText(c.text ?? '', !!c.replace);
        if (c.action === 'delete') return tv.deleteCharacters(c.count ?? 1);
        if (c.action === 'enter') return tv.sendEnter();
        throw new Error(`unknown text action: ${c.action}`);
      case 'power':
        if (c.action === 'off') return tv.powerOff();
        if (c.action === 'on') return tv.powerOn();
        if (c.action === 'screenOff') return tv.screenOff();
        if (c.action === 'screenOn') return tv.screenOn();
        return tv.alive && tv.state.power === 'on' ? tv.powerOff() : tv.powerOn();
      case 'probe':
        // a phone on the off screen asks whether the TV came on; the answer arrives as state
        return tv.probe();
      case 'search':
        return runSearch(tv, { appId: c.appId, query: c.query });
      case 'tap':
        return tv.tapAt(Number(c.x), Number(c.y), {
          width: config.screen_width,
          height: config.screen_height,
          scale: config.pointer_scale,
        });
      case 'capture':
        if (!capture) throw new Error('mini TV is not available');
        if (!client) throw new Error('capture needs the websocket');
        client.watchingCapture = !!c.on;
        if (c.on) {
          capture.watch(client.cid);
          if (capture.frame) send(client, { type: 'capture', supported: true, seq: capture.frame.seq, at: capture.frame.at, url: `api/capture.jpg?seq=${capture.frame.seq}` });
        } else capture.unwatch(client.cid);
        return { supported: capture.supported };
      case 'ha':
        if (!ha) throw new Error('Home Assistant hooks not configured');
        return ha.run(c.entityId);
      case 'movie':
        return movie(c.on);
      case 'toast':
        return tv.toast(c.message);
      case 'refresh':
        await Promise.allSettled([tv.refreshApps(), tv.refreshInputs()]);
        return null;
      default:
        throw new Error(`unknown command: ${c.type}`);
    }
  }

  async function hello(ws) {
    send(ws, {
      type: 'hello',
      state: stateOut(),
      apps: appsPayload(),
      favorites: favorites(),
      inputs: tv.inputs,
      buttons: BUTTON_GROUPS,
      features: features(),
      ambient: { movieMode },
    });
    if (ha?.enabled) {
      try {
        send(ws, { type: 'shortcuts', shortcuts: await ha.list() });
      } catch (err) {
        log.debug(err.message);
      }
    }
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  wss.on('connection', (ws) => {
    ws.cid = nextClient++;
    clients.add(ws);
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    ws.on('close', () => {
      clients.delete(ws);
      capture?.unwatch(ws.cid);
    });
    ws.on('message', async (data) => {
      let cmd;
      try {
        cmd = JSON.parse(data.toString());
      } catch {
        return send(ws, { type: 'result', ok: false, error: 'invalid JSON' });
      }
      try {
        const result = await handle(cmd, ws);
        if (cmd.id !== undefined) send(ws, { type: 'result', id: cmd.id, ok: true, data: result ?? null });
      } catch (err) {
        log.debug(`command ${cmd.type} failed: ${err.message}`);
        send(ws, { type: 'result', id: cmd.id, ok: false, error: err.message, command: cmd.type });
      }
    });
    hello(ws);
  });
  const heartbeat = setInterval(() => {
    for (const ws of clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
  heartbeat.unref();

  const json = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    try {
      if (p === '/api/state' && req.method === 'GET') return json(res, 200, { state: stateOut(), features: features() });
      if (p === '/api/apps' && req.method === 'GET') return json(res, 200, { apps: appsPayload(), favorites: favorites() });
      if (p === '/api/inputs' && req.method === 'GET') return json(res, 200, { inputs: tv.inputs });
      if (p === '/api/buttons' && req.method === 'GET') return json(res, 200, { buttons: BUTTON_GROUPS });
      if (p === '/api/health') return json(res, 200, { ok: true, connection: tv.state.connection });
      if (p === '/api/command' && req.method === 'POST') {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 65536) return json(res, 413, { ok: false, error: 'too large' });
        }
        let cmd;
        try {
          cmd = JSON.parse(body || '{}');
        } catch {
          return json(res, 400, { ok: false, error: 'invalid JSON' });
        }
        try {
          return json(res, 200, { ok: true, data: (await handle(cmd, null)) ?? null });
        } catch (err) {
          return json(res, 400, { ok: false, error: err.message });
        }
      }
      if (p.startsWith('/api/icon/') && req.method === 'GET') {
        // Only proxies icon URLs the TV itself listed (no open proxy).
        const src = tv.appIconUrl(decodeURIComponent(p.slice('/api/icon/'.length)));
        if (!src) return json(res, 404, { error: 'no icon' });
        const { buf, type } = await iconGet(src);
        res.writeHead(200, { 'content-type': type.startsWith('image/') ? type : 'image/png', 'cache-control': 'public, max-age=86400' });
        return res.end(buf);
      }
      if (p === '/api/capture.jpg') {
        if (!capture?.frame) return json(res, 404, { error: 'no frame yet' });
        res.writeHead(200, { 'content-type': capture.frame.type, 'cache-control': 'no-store' });
        return res.end(capture.frame.buf);
      }
      if (p.startsWith('/api/')) return json(res, 404, { error: 'not found' });
      return serveStatic(publicDir, p, res);
    } catch (err) {
      log.warn(`${req.method} ${p}: ${err.message}`);
      if (!res.headersSent) json(res, 502, { error: err.message });
      else res.end();
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname !== '/ws') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  server.on('close', () => {
    clearInterval(heartbeat);
    if (themeTimer) clearInterval(themeTimer);
  });

  return { server, wss, handle, broadcast, clients, pollTheme };
}

function serveStatic(dir, pathname, res) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(dir, rel));
  if (!file.startsWith(path.normalize(dir + path.sep))) {
    res.writeHead(403);
    return res.end();
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      // SPA fallback for unknown non-asset paths
      if (!path.extname(rel)) return serveStatic(dir, '/index.html', res);
      res.writeHead(404);
      return res.end('not found');
    }
    const type = TYPES[path.extname(file)] || 'application/octet-stream';
    // page, scripts and styles revalidate on every load (tiny, LAN), so an update never mixes a new
    // page with an hour-old cached script; icons and images may cache.
    const noCache = /\.(html|js|css|webmanifest)$/.test(rel);
    res.writeHead(200, { 'content-type': type, 'cache-control': noCache ? 'no-cache' : 'public, max-age=3600' });
    res.end(buf);
  });
}
