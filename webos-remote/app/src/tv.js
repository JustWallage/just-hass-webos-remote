import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import WebSocket from 'ws';
import { registrationMessage } from './ssap-manifest.js';
import { isButton } from './buttons.js';
import { normalizeMac, wake } from './wol.js';
import { log as defaultLog } from './log.js';

export const EP = {
  systemInfo: 'ssap://system/getSystemInfo',
  swInfo: 'ssap://com.webos.service.update/getCurrentSWInformation',
  connectionInfo: 'ssap://com.webos.service.connectionmanager/getinfo',
  powerState: 'ssap://com.webos.service.tvpower/power/getPowerState',
  turnOff: 'ssap://system/turnOff',
  screenOff: 'ssap://com.webos.service.tvpower/power/turnOffScreen',
  screenOn: 'ssap://com.webos.service.tvpower/power/turnOnScreen',
  foregroundApp: 'ssap://com.webos.applicationManager/getForegroundAppInfo',
  mediaForeground: 'ssap://com.webos.media/getForegroundAppInfo',
  listApps: 'ssap://com.webos.applicationManager/listApps',
  listLaunchPoints: 'ssap://com.webos.applicationManager/listLaunchPoints',
  launch: 'ssap://system.launcher/launch',
  getVolume: 'ssap://audio/getVolume',
  setVolume: 'ssap://audio/setVolume',
  volumeUp: 'ssap://audio/volumeUp',
  volumeDown: 'ssap://audio/volumeDown',
  setMute: 'ssap://audio/setMute',
  inputs: 'ssap://tv/getExternalInputList',
  switchInput: 'ssap://tv/switchInput',
  currentChannel: 'ssap://tv/getCurrentChannel',
  channelProgram: 'ssap://tv/getChannelProgramInfo',
  pointerSocket: 'ssap://com.webos.service.networkinput/getPointerInputSocket',
  remoteKeyboard: 'ssap://com.webos.service.ime/registerRemoteKeyboard',
  insertText: 'ssap://com.webos.service.ime/insertText',
  deleteCharacters: 'ssap://com.webos.service.ime/deleteCharacters',
  sendEnter: 'ssap://com.webos.service.ime/sendEnterKey',
  play: 'ssap://media.controls/play',
  pause: 'ssap://media.controls/pause',
  stop: 'ssap://media.controls/stop',
  rewind: 'ssap://media.controls/rewind',
  fastForward: 'ssap://media.controls/fastForward',
  toast: 'ssap://system.notifications/createToast',
  screenshot: 'ssap://tv/executeOneShot',
};

const LIVE_TV = 'com.webos.app.livetv';
// Apps where previous/next track make sense; video apps only get play/pause in the UI.
const MUSIC_APPS = [/spotify/i, /deezer/i, /tidal/i, /soundcloud/i, /music/i, /radio/i];

/** MAC of an IPv4 neighbour from the host's ARP table (Linux), or null. */
export function readArpMac(ip, file = '/proc/net/arp') {
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n').slice(1)) {
      const [addr, , flags, mac] = line.trim().split(/\s+/);
      if (addr === ip && flags !== '0x0' && mac && mac !== '00:00:00:00:00:00') return normalizeMac(mac);
    }
  } catch {
    /* no ARP table (not Linux) */
  }
  return null;
}

// webOS power states that mean the TV is (going) off. With Quick Start+ the CX reports
// 'Active' + processing 'Request Suspend' on the way down, then 'Suspend' / 'Active Standby'.
const OFF_STATE = /standby|suspend|power ?off/i;

export class SsapError extends Error {
  constructor(message, payload) {
    super(message);
    this.payload = payload;
  }
}

function initialState() {
  return {
    connection: 'disconnected', // disconnected | connecting | pairing | connected
    power: 'unknown', // on | screen_off | off | unknown
    pairingError: null,
    appId: null,
    appTitle: null,
    appKind: null, // music | tv | app (music apps get skip buttons in the UI)
    playState: null, // playing | paused | null (webOS media pipeline state, not all apps expose it)
    playStateAssumed: false, // true: the app never reported a state; playState is what our last play/pause did
    mediaTitle: null, // only live TV programme info so far (apps don't expose titles over SSAP)
    channel: null,
    volume: null,
    muted: null,
    soundOutput: null,
    keyboard: { open: false, contentType: null, hidden: false },
    tv: null, // { model, sw }
    mac: null, // MAC Wake-on-LAN uses (shown in More > This TV)
    macSource: null, // option | wired | wifi | saved
    ip: null,
  };
}

/**
 * Persistent SSAP client for one LG webOS TV.
 * Emits 'state' (full state object), 'apps', 'inputs' and 'keyboard' events.
 */
export class TvClient extends EventEmitter {
  constructor({
    host,
    store,
    mac,
    wsPort = 3000,
    wssPort = 3001,
    reconnectMs = 5000,
    fastReconnectMs = 1000,
    connectTimeoutMs = 4000,
    requestTimeoutMs = 6000,
    pairingTimeoutMs = 90000,
    broadcast = '255.255.255.255',
    wake: wakeImpl = wake,
    heartbeatMs = 2000, // ping the TV this often; one missed pong = gone
    offHoldMs = 8000, // after power off, don't reconnect to the TV while it is shutting down
    probeMinMs = 1000, // phones on the off screen may ask for a connect attempt at most this often
    readArp = readArpMac,
    log = defaultLog,
  }) {
    super();
    this.host = host;
    this.store = store;
    this.configMac = normalizeMac(mac || '');
    this.wsPort = wsPort;
    this.wssPort = wssPort;
    this.reconnectMs = reconnectMs;
    this.fastReconnectMs = fastReconnectMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.pairingTimeoutMs = pairingTimeoutMs;
    this.broadcast = broadcast;
    this.wake = wakeImpl;
    this.heartbeatMs = heartbeatMs;
    this.offHoldMs = offHoldMs;
    this.probeMinMs = probeMinMs;
    this.readArp = readArp;
    this.log = log;

    this.state = initialState();
    this.state.mac = this.configMac || normalizeMac(store?.get('mac') || '') || null;
    this.state.macSource = this.configMac ? 'option' : this.state.mac ? 'saved' : null;
    // every MAC the TV reported (wired + Wi-Fi): power on wakes all of them, so it also works
    // after the TV moves between cable and Wi-Fi
    this.knownMacs = new Set([this.state.mac, ...(store?.get('macs') || []).map(normalizeMac)].filter(Boolean));
    this.apps = [];
    this.appTitles = new Map();
    this.inputs = [];

    this.ws = null;
    this.pointer = null;
    this.pointerPending = null;
    this.nextId = 1;
    this.pending = new Map();
    this.subscriptions = new Map();
    this.running = false;
    this.timer = null;
    this.fastUntil = 0;
    this.connecting = false;
    this.heartbeat = null;
    this.awaitingPong = false;
    this.lastPong = 0;
    this.offHoldUntil = 0;
    this.lastProbe = 0;
    this.preferWss = store?.get('preferWss') ?? true;
    this.extendedManifest = store?.get('extendedManifest') ?? true;
  }

  // ---------- lifecycle ----------

  start() {
    if (this.running) return;
    this.running = true;
    this.loop();
  }

  async stop() {
    this.running = false;
    clearTimeout(this.timer);
    this.closeSockets();
  }

  async loop() {
    if (!this.running) return;
    if (!this.ws && this.host && !this.connecting && Date.now() >= this.offHoldUntil) {
      this.connecting = true;
      try {
        await this.connect();
      } catch (err) {
        this.log.debug(`connect to ${this.host} failed: ${err.message}`);
      } finally {
        this.connecting = false;
      }
    }
    if (!this.running) return;
    const delay = Date.now() < this.fastUntil ? this.fastReconnectMs : this.reconnectMs;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.loop(), delay);
  }

  /** Reconnect quickly for a while (after Wake-on-LAN). */
  reconnectSoon(ms = 30000) {
    this.fastUntil = Date.now() + ms;
    this.offHoldUntil = 0;
    if (this.running && !this.ws && !this.connecting) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.loop(), 200);
    }
  }

  /**
   * A phone shows the off screen and asks whether the TV came on (it may have been switched on
   * with the Magic Remote). Try to connect now, at most every probeMinMs. When connected, ping
   * at once so a stale connection is found quickly.
   */
  probe() {
    const now = Date.now();
    if (now - this.lastProbe < this.probeMinMs) return;
    this.lastProbe = now;
    if (this.ws) return this.ping();
    if (this.running && !this.connecting && now >= this.offHoldUntil) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.loop(), 0);
    }
  }

  setHost(host) {
    if (host === this.host) return;
    this.host = host;
    this.store?.set('host', host);
    this.closeSockets();
  }

  patch(changes) {
    let changed = false;
    for (const [k, v] of Object.entries(changes)) {
      if (JSON.stringify(this.state[k]) !== JSON.stringify(v)) {
        this.state[k] = v;
        changed = true;
      }
    }
    if (changed) this.emit('state', this.state);
  }

  // ---------- connection ----------

  /**
   * Our own TCP connection under the websocket (plain or TLS), so we can reset it: a plain close
   * lets the OS keep retransmitting unsent key presses to a sleeping TV, and they all land at once
   * when it wakes (the 'phantom presses').
   */
  static createConnection(opts) {
    const raw = net.connect({ host: opts.host, port: Number(opts.port) });
    raw.setNoDelay(true);
    if (opts.protocol !== 'wss:' && !opts.secureContext && opts.defaultPort !== 443) return raw;
    const sock = tls.connect({ socket: raw, rejectUnauthorized: false, servername: net.isIP(opts.host) ? undefined : opts.host });
    sock.rawTcp = raw;
    return sock;
  }

  openSocket(url) {
    return new Promise((resolve, reject) => {
      const secure = url.startsWith('wss:');
      const ws = new WebSocket(url, {
        rejectUnauthorized: false,
        handshakeTimeout: this.connectTimeoutMs,
        createConnection: (opts) => TvClient.createConnection({ ...opts, protocol: secure ? 'wss:' : 'ws:' }),
      });
      const fail = (err) => {
        ws.removeAllListeners();
        ws.on('error', () => {});
        TvClient.kill(ws);
        reject(err);
      };
      ws.once('open', () => {
        ws.removeAllListeners();
        resolve(ws);
      });
      ws.once('error', fail);
      ws.once('unexpected-response', (_req, res) => fail(new Error(`HTTP ${res.statusCode}`)));
    });
  }

  async openMain() {
    const wss = `wss://${this.host}:${this.wssPort}`;
    const plain = `ws://${this.host}:${this.wsPort}`;
    const [first, second] = this.preferWss ? [wss, plain] : [plain, wss];
    try {
      return await this.openSocket(first);
    } catch (err) {
      this.log.debug(`${first} failed (${err.message}), trying ${second}`);
    }
    const ws = await this.openSocket(second);
    this.preferWss = second === wss;
    this.store?.set('preferWss', this.preferWss);
    return ws;
  }

  async connect() {
    // only on the first attempt: while the TV is off the loop polls it, and the phones shouldn't
    // get a state change (connecting -> disconnected) on every poll
    if (this.state.power === 'unknown') this.patch({ connection: 'connecting' });
    let ws;
    try {
      ws = await this.openMain();
    } catch (err) {
      this.patch({ connection: 'disconnected', power: 'off', playState: null });
      throw err;
    }
    this.ws = ws;
    ws.on('message', (data) => this.onMessage(data));
    ws.on('close', () => this.onClose(ws));
    ws.on('error', (err) => this.log.debug(`socket error: ${err.message}`));

    try {
      await this.register();
    } catch (err) {
      this.log.warn(`registration failed: ${err.message}`);
      this.closeSockets();
      throw err;
    }
    // Only call the TV on once it says so itself: a TV that is shutting down (or in Quick Start+
    // standby) can still accept a connection for a moment.
    const power = await this.request(EP.powerState, {}, { timeoutMs: 3000 }).catch((err) => ({ error: err.message }));
    if (power.error === undefined && this.isOffState(power)) {
      this.log.debug(`TV answered but is ${power.state}${power.processing ? ` (${power.processing})` : ''}: treating it as off`);
      this.closeSockets();
      throw new Error('TV is in standby');
    }
    if (power.error && !/404|no such service|not support/i.test(power.error)) {
      this.closeSockets();
      throw new Error(`TV did not answer: ${power.error}`);
    }
    this.startHeartbeat();
    this.patch({ connection: 'connected', power: power.state && /screen off/i.test(power.state) ? 'screen_off' : 'on', pairingError: null });
    this.log.info(`connected to TV at ${this.host}`);
    this.afterConnect().catch((err) => this.log.warn(`setup after connect failed: ${err.message}`));
  }

  isOffState(p) {
    return OFF_STATE.test(String(p?.state || '')) || /suspend|off/i.test(String(p?.processing || '').replace(/screen ?off/i, ''));
  }

  // ---------- liveness ----------

  /** Ping the TV every heartbeatMs; no pong by the next tick = the TV is gone (asleep, no FIN). */
  startHeartbeat() {
    this.stopHeartbeat();
    this.awaitingPong = false;
    this.lastPong = Date.now();
    const ws = this.ws;
    ws.on('pong', () => {
      if (ws !== this.ws) return;
      this.awaitingPong = false;
      this.lastPong = Date.now();
    });
    this.heartbeat = setInterval(() => this.ping(), this.heartbeatMs);
    this.heartbeat.unref?.();
  }

  stopHeartbeat() {
    clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  ping() {
    const ws = this.ws;
    if (!ws) return;
    if (this.awaitingPong) {
      this.log.info('TV stopped answering (asleep or off): marking it off');
      this.closeSockets();
      return;
    }
    this.awaitingPong = true;
    try {
      ws.ping();
    } catch {
      this.closeSockets();
    }
  }

  /** Connected and heard from recently: only then do key presses go out. */
  get alive() {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN && Date.now() - this.lastPong < this.heartbeatMs + 1500;
  }

  assertAlive() {
    if (this.alive) return;
    if (this.ws) this.ping(); // check now instead of waiting for the next tick
    throw new Error('TV not responding');
  }

  async register() {
    const clientKey = this.store?.get('clientKey');
    let reply = await this.sendRegister(clientKey);
    if (reply.type === 'error' && this.extendedManifest) {
      this.log.info(`TV refused the extended manifest (${reply.error}); retrying with the basic one`);
      this.extendedManifest = false;
      this.store?.set('extendedManifest', false);
      reply = await this.sendRegister(clientKey);
    }
    if (reply.type === 'error') throw new SsapError(reply.error || 'registration refused', reply);
    if (reply.type === 'registered') return this.saveKey(reply);
    // type: response, pairingType PROMPT -> the TV shows an allow prompt; wait for "registered"
    this.log.info('pairing prompt shown on the TV: accept it with the Magic Remote');
    this.patch({ connection: 'pairing' });
    const final = await this.waitFor('register_0', this.pairingTimeoutMs);
    if (final.type !== 'registered') {
      const msg = final.error || 'pairing was not accepted';
      this.patch({ pairingError: msg });
      throw new SsapError(msg, final);
    }
    return this.saveKey(final);
  }

  saveKey(msg) {
    const key = msg.payload?.['client-key'];
    if (key) this.store?.set('clientKey', key);
  }

  sendRegister(clientKey) {
    const msg = registrationMessage(clientKey, { extended: this.extendedManifest });
    const p = this.waitFor('register_0', this.requestTimeoutMs);
    this.ws.send(JSON.stringify(msg));
    return p;
  }

  /** Waits for the next message with this id (registration uses fixed ids). */
  waitFor(id, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${id}`));
      }, timeoutMs);
      this.pending.set(id, {
        raw: true,
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
  }

  onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    const sub = this.subscriptions.get(msg.id);
    if (sub) {
      if (msg.type === 'error') {
        this.log.debug(`subscription ${sub.uri} error: ${msg.error}`);
        sub.onError?.(msg);
      } else if (msg.payload?.returnValue === false) {
        this.log.debug(`subscription ${sub.uri} returned false: ${msg.payload.errorText || ''}`);
        sub.onError?.(msg);
      } else {
        try {
          sub.cb(msg.payload || {});
        } catch (err) {
          this.log.warn(`handler for ${sub.uri} failed: ${err.message}`);
        }
      }
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    if (p.raw) {
      // registration: a "response" with pairingType PROMPT is an intermediate message
      if (msg.type === 'response' && msg.payload?.pairingType === 'PROMPT' && !p.sawPrompt) {
        p.sawPrompt = true;
        this.pending.delete(msg.id);
        p.resolve(msg);
        return;
      }
      this.pending.delete(msg.id);
      p.resolve(msg);
      return;
    }
    this.pending.delete(msg.id);
    if (msg.type === 'error') p.reject(new SsapError(msg.error || 'request failed', msg));
    else if (msg.payload?.returnValue === false) p.reject(new SsapError(msg.payload.errorText || 'request failed', msg));
    else p.resolve(msg.payload || {});
  }

  onClose(ws) {
    if (ws !== this.ws) return;
    this.log.info('TV connection closed');
    this.teardown();
  }

  teardown() {
    this.ws = null;
    this.stopHeartbeat();
    this.awaitingPong = false;
    this.closePointer();
    for (const [, p] of this.pending) p.reject(new Error('connection closed'));
    this.pending.clear();
    this.subscriptions.clear();
    this.liveTvSub = null;
    this.patch({
      connection: 'disconnected',
      power: 'off',
      playState: null,
      keyboard: { open: false, contentType: null, hidden: false },
    });
  }

  closeSockets() {
    const ws = this.ws;
    if (!ws) return;
    this.teardown();
    TvClient.kill(ws);
  }

  /** Close a websocket and drop whatever the OS still holds for it (TCP reset). */
  static kill(ws) {
    const raw = ws?._socket?.rawTcp || ws?._socket;
    try {
      if (raw && typeof raw.resetAndDestroy === 'function' && !raw.destroyed) raw.resetAndDestroy();
    } catch {
      /* not a plain TCP socket */
    }
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
  }

  get connected() {
    return this.state.connection === 'connected' && !!this.ws;
  }

  // ---------- requests ----------

  request(uri, payload = {}, { timeoutMs = this.requestTimeoutMs } = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('TV not connected'));
    if (this.heartbeat && !this.alive) {
      this.ping();
      return Promise.reject(new Error('TV not responding'));
    }
    const id = `req_${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout: ${uri}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, type: 'request', uri, payload }));
    });
  }

  subscribe(uri, cb, payload = {}, onError) {
    if (!this.ws) return null;
    const id = `sub_${this.nextId++}`;
    this.subscriptions.set(id, { uri, cb, onError });
    this.ws.send(JSON.stringify({ id, type: 'subscribe', uri, payload }));
    return id;
  }

  async afterConnect() {
    // Each step is independent: a TV without one API must not break the others.
    const safe = (p) => p.catch((err) => this.log.debug(err.message));
    this.subscribe(EP.powerState, (p) => this.onPowerState(p), { subscribe: true });
    this.subscribe(EP.foregroundApp, (p) => this.onForegroundApp(p), { subscribe: true });
    this.subscribe(EP.mediaForeground, (p) => this.onMedia(p), { subscribe: true });
    this.subscribe(EP.getVolume, (p) => this.onVolume(p), { subscribe: true });
    this.subscribe(EP.remoteKeyboard, (p) => this.onKeyboard(p), { subscribe: true });
    this.subscribe(EP.listLaunchPoints, (p) => this.onLaunchPoints(p), { subscribe: true });
    await Promise.all([
      safe(this.refreshInfo()),
      safe(this.refreshApps()),
      safe(this.refreshInputs()),
      safe(this.ensurePointer()),
    ]);
  }

  async refreshInfo() {
    const [sys, sw, conn] = await Promise.all([
      this.request(EP.systemInfo).catch(() => ({})),
      this.request(EP.swInfo).catch(() => ({})),
      this.request(EP.connectionInfo).catch(() => ({})),
    ]);
    // The MAC of the interface the TV is actually connected on (its ip = the address we talk to, or
    // state 'connected'); a wired MAC alone doesn't wake a TV that is on Wi-Fi.
    const nics = [
      ['wired', conn?.wiredInfo],
      ['wifi', conn?.wifiInfo],
    ].map(([kind, i]) => ({ kind, mac: normalizeMac(i?.macAddress || ''), ip: i?.ipAddress || null, up: /^connected$/i.test(i?.state || '') }))
      .filter((n) => n.mac);
    // Best evidence first: the MAC this host actually talks to (ARP), then the interface with our
    // IP, then the one that says it is connected.
    const arpMac = normalizeMac(this.readArp?.(this.host) || '') || null;
    let active = (arpMac && nics.find((n) => n.mac === arpMac)) || nics.find((n) => n.ip && n.ip === this.host) || nics.find((n) => n.up) || nics[0];
    if (arpMac && (!active || active.mac !== arpMac)) {
      active = { kind: 'network', mac: arpMac, ip: this.host, up: true };
      nics.push(active);
    }
    for (const n of nics) this.knownMacs.add(n.mac);
    let mac = this.state.mac;
    let macSource = this.state.macSource;
    if (this.configMac) [mac, macSource] = [this.configMac, 'option'];
    else if (active) [mac, macSource] = [active.mac, active.kind];
    if (mac && !this.configMac) this.store?.set('mac', mac);
    if (nics.length) this.store?.set('macs', [...this.knownMacs]);
    if (mac && (mac !== this.state.mac || macSource !== this.state.macSource)) {
      const others = [...this.knownMacs].filter((m) => m !== mac);
      this.log.info(
        `TV MAC for Wake-on-LAN: ${mac} (${macSource === 'option' ? 'from the tv_mac option' : `detected, ${{ wifi: 'Wi-Fi', wired: 'wired', network: 'from the network' }[macSource] || macSource}`})` +
          (others.length ? `; also waking ${others.join(', ')}` : ''),
      );
    }
    this.patch({
      mac,
      macSource,
      ip: active?.ip || this.host || null,
      tv: { model: sys.modelName || sw.model_name || null, sw: sw.major_ver ? `${sw.major_ver}.${sw.minor_ver}` : null },
    });
  }

  async refreshApps() {
    const res = await this.request(EP.listApps);
    for (const app of res.apps || []) this.appTitles.set(app.id, app.title);
    if (this.state.appId) this.patch({ appTitle: this.appTitles.get(this.state.appId) || this.state.appTitle });
    if (!this.apps.length) {
      // listLaunchPoints normally fills this; fall back to visible apps
      this.setApps((res.apps || []).filter((a) => a.visible !== false).map((a) => ({ id: a.id, title: a.title, icon: a.icon || a.largeIcon })));
    }
  }

  onLaunchPoints(p) {
    if (Array.isArray(p.launchPoints)) {
      this.setApps(p.launchPoints.map((a) => ({ id: a.id, title: a.title, icon: a.largeIcon || a.icon })));
    } else if (p.change === 'added' || p.change === 'updated') {
      const a = p;
      const rest = this.apps.filter((x) => x.id !== a.id);
      this.setApps([...rest, { id: a.id, title: a.title, icon: a.largeIcon || a.icon }]);
    } else if (p.change === 'removed') {
      this.setApps(this.apps.filter((x) => x.id !== p.id));
    }
  }

  setApps(apps) {
    this.apps = apps.filter((a) => a.id);
    for (const a of this.apps) if (a.title) this.appTitles.set(a.id, a.title);
    this.emit('apps', this.apps);
  }

  async refreshInputs() {
    const res = await this.request(EP.inputs);
    this.inputs = (res.devices || []).map((d) => ({ id: d.id, label: d.label, connected: !!d.connected, appId: d.appId, icon: d.icon }));
    this.emit('inputs', this.inputs);
  }

  appIconUrl(appId) {
    const app = this.apps.find((a) => a.id === appId);
    return app?.icon || null;
  }

  // ---------- state handlers ----------

  onPowerState(p) {
    if (this.isOffState(p)) {
      // the TV is going to sleep: drop the connection now, so nothing is queued for it and the
      // phones show the off screen; the reconnect loop sees when it is back
      this.log.info(`TV is switching off (${p.state || ''}${p.processing ? `, ${p.processing}` : ''})`);
      this.offHoldUntil = Date.now() + this.offHoldMs;
      this.closeSockets();
      return;
    }
    this.patch({ power: /screen off/i.test(String(p.state || '')) ? 'screen_off' : 'on' });
  }

  onForegroundApp(p) {
    const appId = p.appId || null;
    const title = appId ? this.appTitles.get(appId) || appId : null;
    const appKind = !appId ? null : appId === LIVE_TV ? 'tv' : MUSIC_APPS.some((r) => r.test(appId) || r.test(title)) ? 'music' : 'app';
    const changes = { appId, appTitle: title, appKind };
    if (appId !== this.state.appId) {
      changes.playState = null;
      changes.playStateAssumed = false;
      changes.mediaTitle = null;
      this.playReported = false;
    }
    this.patch(changes);
    if (appId === LIVE_TV) this.watchLiveTv();
  }

  onMedia(p) {
    const list = Array.isArray(p.foregroundAppInfo) ? p.foregroundAppInfo : [];
    const mine = list.find((m) => m.appId === this.state.appId) || list[0];
    const raw = mine?.playState || null;
    const playState = raw === 'playing' ? 'playing' : raw === 'paused' ? 'paused' : null;
    if (playState) {
      this.playReported = true;
      this.patch({ playState, playStateAssumed: false });
    } else if (!this.state.playStateAssumed) {
      // Apps like Spotify never report a state: keep the one our own play/pause set.
      this.patch({ playState: null });
    }
  }

  onVolume(p) {
    const v = p.volumeStatus || p;
    this.patch({
      volume: typeof v.volume === 'number' ? v.volume : this.state.volume,
      muted: typeof v.muteStatus === 'boolean' ? v.muteStatus : typeof v.muted === 'boolean' ? v.muted : this.state.muted,
      soundOutput: v.soundOutput || this.state.soundOutput,
    });
  }

  onKeyboard(p) {
    const w = p.currentWidget;
    if (!w) return; // the first reply only confirms the subscription
    const keyboard = { open: !!w.focus, contentType: w.contentType || null, hidden: !!w.hiddenText };
    this.patch({ keyboard });
    this.emit('keyboard', keyboard);
  }

  watchLiveTv() {
    if (this.liveTvSub && this.subscriptions.has(this.liveTvSub)) return;
    this.liveTvSub = this.subscribe(EP.currentChannel, (c) => {
      this.patch({ channel: c.channelName ? `${c.channelNumber || ''} ${c.channelName}`.trim() : null });
      this.request(EP.channelProgram)
        .then((info) => {
          const now = Array.isArray(info.programList) ? info.programList[0] : null;
          this.patch({ mediaTitle: now?.programName || null });
        })
        .catch(() => {});
    }, { subscribe: true });
  }

  // ---------- pointer socket (buttons, touchpad) ----------

  async ensurePointer() {
    if (this.pointer && this.pointer.readyState === WebSocket.OPEN) return this.pointer;
    if (this.pointerPending) return this.pointerPending;
    this.pointerPending = (async () => {
      const res = await this.request(EP.pointerSocket);
      if (!res.socketPath) throw new Error('TV gave no pointer socket path');
      const sock = await this.openSocket(res.socketPath);
      sock.on('close', () => {
        if (this.pointer === sock) this.pointer = null;
      });
      sock.on('error', () => {});
      this.pointer = sock;
      return sock;
    })();
    try {
      return await this.pointerPending;
    } finally {
      this.pointerPending = null;
    }
  }

  closePointer() {
    if (this.pointer) {
      TvClient.kill(this.pointer);
      this.pointer = null;
    }
  }

  async sendPointer(frame) {
    this.assertAlive();
    const sock = await this.ensurePointer();
    sock.send(frame);
  }

  async button(name) {
    if (!isButton(name)) throw new Error(`unknown button: ${name}`);
    await this.sendPointer(`type:button\nname:${name}\n\n`);
  }

  async move(dx, dy, drag = false) {
    await this.sendPointer(`type:move\ndx:${Math.round(dx)}\ndy:${Math.round(dy)}\ndown:${drag ? 1 : 0}\n\n`);
  }

  async click() {
    await this.sendPointer('type:click\n\n');
  }

  async scroll(dx, dy) {
    await this.sendPointer(`type:scroll\ndx:${Math.round(dx)}\ndy:${Math.round(dy)}\n\n`);
  }

  /**
   * Click an absolute spot (0..1 of the screen): park the pointer in the top-left corner with big
   * negative moves, then walk to the target in small steps (big steps get accelerated) and click.
   * Experimental: pointer acceleration differs per firmware, hence the scale option.
   */
  async tapAt(x, y, { width = 1920, height = 1080, scale = 1, step = 15 } = {}) {
    const frames = [];
    for (let i = 0; i < 30; i++) frames.push('type:move\ndx:-100\ndy:-100\ndown:0\n\n');
    let tx = Math.round(Math.max(0, Math.min(1, x)) * width * scale);
    let ty = Math.round(Math.max(0, Math.min(1, y)) * height * scale);
    while (tx > 0 || ty > 0) {
      const dx = Math.min(step, tx);
      const dy = Math.min(step, ty);
      frames.push(`type:move\ndx:${dx}\ndy:${dy}\ndown:0\n\n`);
      tx -= dx;
      ty -= dy;
    }
    frames.push('type:click\n\n');
    this.assertAlive();
    const sock = await this.ensurePointer();
    for (const f of frames) sock.send(f);
  }

  // ---------- commands ----------

  launch(appId, params) {
    const payload = { id: appId };
    if (params?.contentId) payload.contentId = params.contentId;
    if (params?.params) payload.params = params.params;
    return this.request(EP.launch, payload);
  }

  setVolume(volume) {
    return this.request(EP.setVolume, { volume: Math.max(0, Math.min(100, Math.round(volume))) });
  }

  volumeUp() {
    return this.request(EP.volumeUp);
  }

  volumeDown() {
    return this.request(EP.volumeDown);
  }

  setMute(mute) {
    return this.request(EP.setMute, { mute: !!mute });
  }

  switchInput(inputId) {
    return this.request(EP.switchInput, { inputId });
  }

  insertText(text, replace = false) {
    return this.request(EP.insertText, { text: String(text), replace: !!replace });
  }

  deleteCharacters(count = 1) {
    return this.request(EP.deleteCharacters, { count: Math.max(1, Math.round(count)) });
  }

  sendEnter() {
    return this.request(EP.sendEnter);
  }

  async media(action) {
    const uri = { play: EP.play, pause: EP.pause, stop: EP.stop, rewind: EP.rewind, fastForward: EP.fastForward }[action];
    if (!uri) throw new Error(`unknown media action: ${action}`);
    const res = await this.request(uri);
    // The TV reports play state for its own media pipeline only. For apps that don't (Spotify),
    // remember what we told it so the UI can show pause while playing and the toggle can pause.
    const assumed = { play: 'playing', pause: 'paused', stop: 'paused' }[action];
    if (assumed && !this.playReported) this.patch({ playState: assumed, playStateAssumed: true });
    return res;
  }

  /**
   * Play/pause as a real toggle: from the reported state, else from our last command. Unknown
   * (nothing reported, nothing sent yet) counts as playing, so the first tap pauses: the button
   * is mostly pressed to stop what is on.
   */
  playPause() {
    return this.media(this.state.playState === 'paused' ? 'play' : 'pause');
  }

  /**
   * Next/previous track. webOS has no next/previous SSAP call or key name: media.controls
   * rewind/fastForward and the REWIND/FASTFORWARD keys seek inside the track. Mode 'channel'
   * (default) sends CHANNELUP/CHANNELDOWN, which TV music apps map to next/previous; mode 'seek'
   * is the old rewind/fast-forward behaviour.
   */
  track(dir, mode = 'channel') {
    if (dir !== 'next' && dir !== 'prev') throw new Error(`unknown track direction: ${dir}`);
    if (mode === 'seek') return this.media(dir === 'next' ? 'fastForward' : 'rewind');
    return this.button(dir === 'next' ? 'CHANNELUP' : 'CHANNELDOWN');
  }

  toast(message) {
    return this.request(EP.toast, { message: String(message) });
  }

  screenOff() {
    return this.request(EP.screenOff, { standbyMode: 'active' });
  }

  screenOn() {
    return this.request(EP.screenOn, { standbyMode: 'active' });
  }

  /**
   * Off, whatever the TV answers: it often drops off the network before it replies. Afterwards
   * the reconnect loop waits offHoldMs so a TV that is still shutting down isn't seen as on.
   */
  async powerOff() {
    let error = null;
    if (this.alive) await this.request(EP.turnOff, {}, { timeoutMs: 2500 }).catch((err) => (error = err));
    this.offHoldUntil = Date.now() + this.offHoldMs;
    this.closeSockets();
    this.patch({ connection: 'disconnected', power: 'off', playState: null });
    if (error) this.log.debug(`turnOff: ${error.message} (TV went away first; treated as off)`);
  }

  async powerOn() {
    if (this.alive && this.state.power === 'screen_off') {
      await this.screenOn();
      return { method: 'screen_on' };
    }
    const mac = this.state.mac;
    if (!mac) throw new Error('TV MAC unknown: set tv_mac in the app options (or connect once while the TV is on)');
    const macs = [mac, ...[...this.knownMacs].filter((m) => m !== mac)];
    const sent = await this.wake(macs, { broadcast: this.broadcast, host: this.host });
    this.log.info(
      `power on: Wake-on-LAN for ${sent.macs.join(' + ')} sent to ${sent.targets.join(', ')} (ports ${sent.ports.join('/')}, ${sent.rounds}x)` +
        (sent.errors.length ? `; send errors: ${sent.errors.join('; ')}` : '') +
        '. No reaction? On the TV turn on "TV On With Mobile" > "Turn on via Wi-Fi" (needed even when wired).',
    );
    this.reconnectSoon(60000);
    return { method: 'wol', mac, macs: sent.macs, targets: sent.targets };
  }

  screenshot() {
    // Returns { imageUri } pointing at a 960x540 JPEG on the TV (reported working on CX).
    return this.request(EP.screenshot, {});
  }
}
