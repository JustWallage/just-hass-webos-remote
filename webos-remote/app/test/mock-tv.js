// Mock LG webOS TV speaking SSAP over a plain ws:// port, with a pointer input socket and a
// screenshot endpoint. Used by the tests; run it directly (`npm run mock`) to try the UI without a
// TV: TV_HOST=127.0.0.1 MOCK_PORT=3000 then start the add-on with TV_HOST=127.0.0.1.
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';

export class MockTv extends EventEmitter {
  constructor({ autoAccept = true, acceptDelayMs = 20, rejectExtended = false } = {}) {
    super();
    this.autoAccept = autoAccept;
    this.acceptDelayMs = acceptDelayMs;
    this.rejectExtended = rejectExtended;
    this.clientKey = 'mock-client-key-123';
    this.registrations = [];
    this.requests = [];
    this.pointerFrames = [];
    this.subs = new Map(); // uri -> [{ws,id}]
    this.state = {
      appId: 'com.webos.app.home',
      volume: 12,
      muted: false,
      playState: null,
      power: 'Active',
      text: '',
    };
    this.apps = [
      { id: 'netflix', title: 'Netflix', icon: null },
      { id: 'youtube.leanback.v4', title: 'YouTube', icon: null },
      { id: 'com.videoland.app', title: 'Videoland', icon: null },
      { id: 'nl.npo.start', title: 'NPO Start', icon: null },
      { id: 'spotify-beehive', title: 'Spotify', icon: null },
      { id: 'com.disney.disneyplus-prod', title: 'Disney+', icon: null },
      { id: 'com.webos.app.home', title: 'Home', icon: null },
    ];
  }

  async start() {
    this.http = http.createServer((req, res) => {
      if (req.url.startsWith('/resources/icon/')) {
        res.writeHead(200, { 'content-type': 'image/png' });
        return res.end(Buffer.from('PNGDATA'));
      }
      if (req.url === '/resources/capture.jpg') {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        return res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      }
      res.writeHead(404);
      res.end();
    });
    this.wss = new WebSocketServer({ noServer: true });
    this.http.on('upgrade', (req, socket, head) => {
      if (this.offline) return socket.destroy();
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        if (req.url === '/resources/pointer') this.onPointer(ws);
        else this.onMain(ws);
      });
    });
    await new Promise((r) => this.http.listen(0, '127.0.0.1', r));
    this.port = this.http.address().port;
    const base = `http://127.0.0.1:${this.port}`;
    for (const a of this.apps) a.icon = `${base}/resources/icon/${a.id}.png`;
    return this;
  }

  async stop() {
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
    await new Promise((r) => this.http.close(r));
  }

  /** Simulate the TV switching off: drop every connection. */
  dropAll() {
    for (const c of this.wss.clients) c.terminate();
  }

  onPointer(ws) {
    this.pointer = ws;
    ws.on('message', (d) => {
      const frame = d.toString();
      this.pointerFrames.push(frame);
      this.emit('pointer', frame);
    });
  }

  send(ws, msg) {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
  }

  push(uri, payload) {
    for (const { ws, id } of this.subs.get(uri) || []) this.send(ws, { type: 'response', id, payload: { returnValue: true, ...payload } });
  }

  onMain(ws) {
    this.main = ws;
    ws.on('message', (d) => {
      const msg = JSON.parse(d.toString());
      if (msg.type === 'register') return this.onRegister(ws, msg);
      if (!ws.registered) return this.send(ws, { type: 'error', id: msg.id, error: '401 insufficient permissions (not registered)' });
      const uri = msg.uri.replace('ssap://', '');
      this.requests.push({ uri, payload: msg.payload, type: msg.type });
      this.emit('request', { uri, payload: msg.payload });
      if (msg.type === 'subscribe') {
        const list = this.subs.get(uri) || [];
        list.push({ ws, id: msg.id });
        this.subs.set(uri, list);
      }
      const reply = this.answer(uri, msg.payload || {});
      if (reply === undefined) return undefined;
      if (reply === null) return this.send(ws, { type: 'error', id: msg.id, error: `404 no such service or method: ${uri}` });
      if (reply.__error) return this.send(ws, { type: 'error', id: msg.id, error: reply.__error });
      this.send(ws, { type: 'response', id: msg.id, payload: { returnValue: true, ...reply } });
    });
  }

  onRegister(ws, msg) {
    const perms = msg.payload.manifest.permissions;
    this.registrations.push({ key: msg.payload['client-key'] || null, permissions: perms.length });
    if (this.rejectExtended && perms.includes('CAPTURE_TV_SCREEN')) {
      return this.send(ws, { type: 'error', id: msg.id, error: '500 Application error' });
    }
    const ok = () => {
      ws.registered = true;
      this.send(ws, { type: 'registered', id: msg.id, payload: { 'client-key': this.clientKey } });
    };
    if (msg.payload['client-key'] === this.clientKey) return ok();
    this.send(ws, { type: 'response', id: msg.id, payload: { pairingType: 'PROMPT', returnValue: true } });
    this.emit('prompt');
    if (this.autoAccept) setTimeout(ok, this.acceptDelayMs);
    else this.pendingAccept = ok;
  }

  answer(uri, payload) {
    const base = `127.0.0.1:${this.port}`;
    switch (uri) {
      case 'system/getSystemInfo':
        return { modelName: 'OLED48CX6LB' };
      case 'com.webos.service.update/getCurrentSWInformation':
        return { product_name: 'webOSTV 5.0', major_ver: '05', minor_ver: '30.10' };
      case 'com.webos.service.connectionmanager/getinfo':
        return this.connInfo || { wiredInfo: { macAddress: 'a8:23:fe:01:02:03' }, wifiInfo: { macAddress: 'a8:23:fe:01:02:04' } };
      case 'com.webos.service.tvpower/power/getPowerState':
        return { state: this.state.power };
      case 'com.webos.applicationManager/getForegroundAppInfo':
        return { appId: this.state.appId, windowId: '', processId: '' };
      case 'com.webos.media/getForegroundAppInfo':
        if (this.silentMedia) return { foregroundAppInfo: [] };
        return { foregroundAppInfo: this.state.playState ? [{ appId: this.state.appId, playState: this.state.playState }] : [] };
      case 'audio/getVolume':
        return { volumeStatus: { volume: this.state.volume, muteStatus: this.state.muted, soundOutput: 'external_optical' } };
      case 'com.webos.applicationManager/listApps':
        return { apps: this.apps };
      case 'com.webos.applicationManager/listLaunchPoints':
        return { launchPoints: this.apps.filter((a) => a.id !== 'com.webos.app.home') };
      case 'tv/getExternalInputList':
        return { devices: [{ id: 'HDMI_1', label: 'HDMI 1', connected: true, appId: 'com.webos.app.hdmi1' }] };
      case 'com.webos.service.networkinput/getPointerInputSocket':
        return { socketPath: `ws://${base}/resources/pointer` };
      case 'com.webos.service.ime/registerRemoteKeyboard':
        return {};
      case 'com.webos.service.ime/insertText':
        this.state.text += payload.text;
        return {};
      case 'com.webos.service.ime/deleteCharacters':
        this.state.text = this.state.text.slice(0, -payload.count);
        return {};
      case 'com.webos.service.ime/sendEnterKey':
        return {};
      case 'system.launcher/launch':
        this.setApp(payload.id);
        return { id: payload.id, sessionId: 'x' };
      case 'audio/setVolume':
        this.state.volume = payload.volume;
        this.push('audio/getVolume', { volumeStatus: { volume: this.state.volume, muteStatus: this.state.muted } });
        return {};
      case 'audio/volumeUp':
        // like the CX with sound out over optical: refused (its volume daemon still sees it)
        if (this.refuseVolume) return { __error: '19 Invalid volumeUp Parameters requested' };
        return this.answer('audio/setVolume', { volume: this.state.volume + 1 });
      case 'audio/volumeDown':
        if (this.refuseVolume) return { __error: '19 Invalid volumeDown Parameters requested' };
        return this.answer('audio/setVolume', { volume: this.state.volume - 1 });
      case 'audio/setMute':
        // like the CX with sound out over optical
        if (this.refuseMute) return { __error: '19 Invalid muteVolume Parameters requested' };
        this.state.muted = payload.mute;
        this.push('audio/getVolume', { volumeStatus: { volume: this.state.volume, muteStatus: this.state.muted } });
        return {};
      case 'media.controls/play':
        this.setPlay('playing');
        return {};
      case 'media.controls/pause':
        this.setPlay('paused');
        return {};
      case 'media.controls/stop':
      case 'media.controls/rewind':
      case 'media.controls/fastForward':
      case 'tv/switchInput':
      case 'system.notifications/createToast':
      case 'com.webos.service.tvpower/power/turnOnScreen':
      case 'com.webos.service.tvpower/power/turnOffScreen':
        // like the CX: the power state subscription reports the screen change
        this.state.power = uri.endsWith('turnOffScreen') ? 'Screen Off' : 'Active';
        setTimeout(() => this.push('com.webos.service.tvpower/power/getPowerState', { state: this.state.power }), 10);
        return {};
      case 'system/turnOff':
        setTimeout(() => this.dropAll(), 10);
        if (this.silentTurnOff) return undefined; // the real TV often drops off before it answers
        return {};
      case 'tv/executeOneShot':
        return { imageUri: `http://${base}/resources/capture.jpg` };
      default:
        return null;
    }
  }

  setApp(appId) {
    this.state.appId = appId;
    this.state.playState = null;
    this.push('com.webos.applicationManager/getForegroundAppInfo', { appId });
  }

  setPlay(playState) {
    this.state.playState = playState;
    if (this.silentMedia) return; // like Spotify: the media pipeline never reports it
    this.push('com.webos.media/getForegroundAppInfo', { foregroundAppInfo: [{ appId: this.state.appId, playState }] });
  }

  /** Simulate a text field getting/losing focus on the TV. */
  keyboard(open) {
    this.push('com.webos.service.ime/registerRemoteKeyboard', {
      currentWidget: { focus: open, contentType: 'text', hiddenText: false, predictionEnabled: true },
    });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const tv = new MockTv();
  await tv.start();

  console.log(`mock TV on ws://127.0.0.1:${tv.port} (start the add-on with: TV_HOST=127.0.0.1 TV_WS_PORT=${tv.port} TV_WSS_PORT=1 DATA_DIR=./data-dev OPTIONS_PATH=none npm start)`);
  tv.on('pointer', (f) => console.log('pointer:', JSON.stringify(f)));
  tv.on('request', (r) => console.log('ssap:', r.uri, JSON.stringify(r.payload)));
}
