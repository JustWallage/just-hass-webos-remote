import path from 'node:path';
import { loadConfig } from './config.js';
import { Store } from './store.js';
import { TvClient } from './tv.js';
import { Capture } from './capture.js';
import { HomeAssistant } from './ha.js';
import { createServer } from './server.js';
import http from 'node:http';
import { discover } from './discover.js';
import { startMdns } from './mdns.js';
import { log, setLevel } from './log.js';

const config = loadConfig();
setLevel(config.log_level);
const store = new Store(path.join(config.data_dir, 'state.json'));

let host = config.tv_host || store.get('host') || '';
if (!host) {
  log.info('tv_host not set: searching the network for an LG webOS TV (it must be on)...');
  const found = await discover();
  if (found.length) {
    host = found[0];
    store.set('host', host);
    log.info(`found TV at ${host}${found.length > 1 ? ` (also: ${found.slice(1).join(', ')}; set tv_host to pick)` : ''}`);
  } else {
    log.warn('no TV found; set tv_host in the add-on options. Will retry discovery every minute.');
  }
}

const tv = new TvClient({
  host,
  store,
  mac: config.tv_mac,
  broadcast: config.wol_broadcast,
  wsPort: Number(process.env.TV_WS_PORT) || 3000,
  wssPort: Number(process.env.TV_WSS_PORT) || 3001,
  log,
});
if (config.tv_mac && !tv.configMac) log.warn(`tv_mac "${config.tv_mac}" is not a valid MAC address (want aa:bb:cc:dd:ee:ff); ignoring it`);
if (tv.state.mac) log.info(`TV MAC for Wake-on-LAN: ${tv.state.mac} (${tv.state.macSource === 'option' ? 'from the tv_mac option' : 'detected earlier'})`);
else log.info('TV MAC not known yet: it is read from the TV once it is on and connected (or set tv_mac in the options)');
// Mini TV: capture runs only while a phone has the Mini TV tab open, so it's always available.
const capture = new Capture(tv, { intervalMs: config.mini_tv_interval_ms, log });
const ha = new HomeAssistant({
  shortcuts: config.ha_shortcuts,
  supervisorToken: config.supervisor_token,
  url: config.ha_url,
  token: config.ha_token,
  log,
});
log.info(
  ha.available
    ? `Home Assistant API: ${config.ha_url ? config.ha_url : 'via the Supervisor'}`
    : 'Home Assistant API: not available (no Supervisor token and no ha_url/ha_token); Movie button and theme hooks are off',
);

tv.on('state', (s) => log.debug('state', s));
let lastConnection = null;
tv.on('state', (s) => {
  if (s.connection === lastConnection) return;
  lastConnection = s.connection;
  if (s.connection === 'pairing') log.info('>>> Accept the pairing prompt on the TV with the Magic Remote <<<');
});
tv.start();

if (!host) {
  const retry = setInterval(async () => {
    const found = await discover();
    if (found.length) {
      clearInterval(retry);
      store.set('host', found[0]);
      log.info(`found TV at ${found[0]}`);
      tv.setHost(found[0]);
    }
  }, 60000);
}

const { server } = createServer({ tv, config, capture, ha, log });
server.listen(config.port, () => log.info(`phone remote on http://0.0.0.0:${config.port}`));

// http://<mdns_name>.local: an mDNS name for this machine plus the same app on port 80, so the
// address needs no IP and no :port. Either part failing (port 80 taken) only logs a warning.
const mdns = config.mdns_name ? startMdns({ name: config.mdns_name, log }) : null;
let server80 = null;
if (config.listen_port_80 && Number(config.port) !== 80) {
  server80 = http.createServer();
  server80.on('request', (req, res) => server.emit('request', req, res));
  server80.on('upgrade', (req, socket, head) => server.emit('upgrade', req, socket, head));
  server80.on('error', (err) => log.warn(`port 80: ${err.message} (use :${config.port} in the address)`));
  server80.listen(80, () => log.info(`phone remote also on port 80${mdns ? `: http://${mdns.host}` : ''}`));
}

const shutdown = () => {
  tv.stop();
  mdns?.stop();
  server80?.close();
  server.close();
  setTimeout(() => process.exit(0), 300).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
