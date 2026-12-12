// Dev setup without a TV: starts the mock TV and the add-on (mini TV on) on PORT (default 8765).
// Type commands on stdin to poke the mock TV: kb (TV shows a text field), kb0 (field closed),
// off (TV goes away) / freeze (TV sleeps silently) / on (back), play, pause, app <id>.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { MockTv } from './mock-tv.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const tv = await new MockTv().start();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webos-dev-'));
fs.writeFileSync(path.join(dir, 'options.json'), JSON.stringify({ mini_tv: true, mini_tv_interval_ms: 1000, mdns_name: '', listen_port_80: false }));
const port = process.env.PORT || '8765';
const app = spawn(process.execPath, [path.join(here, '..', 'src', 'main.js')], {
  stdio: 'inherit',
  env: { ...process.env, TV_HOST: '127.0.0.1', TV_WS_PORT: String(tv.port), TV_WSS_PORT: '1', DATA_DIR: dir, OPTIONS_PATH: path.join(dir, 'options.json'), PORT: port },
});
console.log(`mock TV ws://127.0.0.1:${tv.port}; remote on http://127.0.0.1:${port}`);
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const [c, arg] = l.trim().split(/\s+/);
  if (c === 'kb') tv.keyboard(true);
  else if (c === 'kb0') tv.keyboard(false);
  else if (c === 'off') {
    tv.offline = true;
    tv.dropAll();
  } else if (c === 'freeze') {
    // like the real TV going to sleep: no FIN, it just stops answering (and refuses new connects)
    tv.offline = true;
    for (const ws of tv.wss.clients) ws._socket.pause();
  } else if (c === 'on') tv.offline = false;
  else if (c === 'play') tv.setPlay('playing');
  else if (c === 'pause') tv.setPlay('paused');
  else if (c === 'app') tv.setApp(arg);
});
const stop = () => {
  app.kill();
  tv.stop().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
