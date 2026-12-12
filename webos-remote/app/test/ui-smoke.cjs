// UI smoke test (not part of `npm test`): runs the mock TV + the add-on server in-process and drives
// the phone UI with Playwright/Chromium at 412x915 (Just's phone), 390x844 and 360x740.
//   node test/ui-smoke.cjs [screenshot-dir]
// Needs `playwright` resolvable (global install is fine) and its Chromium.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const SHOTS = process.argv[2] || null;
const here = __dirname;
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(25);
  }
}
let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
};

(async () => {
  const { MockTv } = await import(path.join(here, 'mock-tv.js'));
  const { TvClient } = await import(path.join(here, '..', 'src', 'tv.js'));
  const { Store } = await import(path.join(here, '..', 'src', 'store.js'));
  const { Capture } = await import(path.join(here, '..', 'src', 'capture.js'));
  const { HomeAssistant } = await import(path.join(here, '..', 'src', 'ha.js'));
  const { createServer } = await import(path.join(here, '..', 'src', 'server.js'));
  const { DEFAULTS } = await import(path.join(here, '..', 'src', 'config.js'));

  const mock = await new MockTv().start();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webos-ui-'));
  const tv = new TvClient({ host: '127.0.0.1', wsPort: mock.port, wssPort: 1, store: new Store(path.join(dir, 's.json')), reconnectMs: 100, log: quiet });
  tv.start();
  await until(() => tv.state.connection === 'connected' && tv.apps.length, 'TV connected');
  const haStates = { 'input_boolean.movie_mode': 'off', 'scene.cinema': 'scening' };
  const fakeFetch = async (url) => ({
    ok: true,
    status: 200,
    json: async () => (url.includes('/states/') ? { state: haStates[decodeURIComponent(url.split('/states/')[1])] ?? 'off' } : []),
  });
  const ha = new HomeAssistant({ shortcuts: [{ name: 'Cinema lights', entity_id: 'scene.cinema' }], supervisorToken: 'x', fetchImpl: fakeFetch, log: quiet });
  const config = { ...DEFAULTS, theme_poll_ms: 200 };
  const capture = new Capture(tv, { intervalMs: 300, log: quiet });
  const srv = createServer({ tv, config, capture, ha, log: quiet });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.server.address().port}/`;
  const frames = (name) => mock.pointerFrames.filter((f) => f.includes(`name:${name}\n`)).length;
  const reqs = (uri) => mock.requests.filter((r) => r.uri === uri).length;

  const browser = await chromium.launch();
  try {
    for (const [w, h] of [
      [412, 915],
      [390, 844],
      [360, 740],
    ]) {
      console.log(`\n--- ${w}x${h} ---`);
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, serviceWorkers: 'block' });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
      const shot = async (name) => {
        if (!SHOTS) return;
        await page.waitForSelector('#toast:not(.show)', { state: 'attached', timeout: 5000 });
        await sleep(450); // let transitions settle
        await page.screenshot({ path: path.join(SHOTS, `${name}-${w}.png`) });
      };

      await page.goto(url);
      await page.waitForSelector('#main:not([data-off])');
      await page.waitForSelector('.appb[data-act="app"]');

      // layout: no page scroll, every row on the same 16px edges
      const lay = await page.evaluate(() => {
        const r = (s) => document.querySelector(s).getBoundingClientRect();
        const all = (s) => [...document.querySelectorAll(s)].map((e) => e.getBoundingClientRect());
        const apps = all('#apps .art');
        const circ = all('.cluster .circ');
        const m = document.querySelector('#main');
        const sh = r('.shell');
        const appBtns = [...document.querySelectorAll('#apps .appb')];
        return {
          shell: { left: sh.left, right: sh.right },
          lastApp: appBtns.at(-1).dataset.arg,
          scale: Number(document.body.dataset.scale),
          docScroll: document.scrollingElement.scrollHeight - innerHeight,
          mainScroll: m.scrollHeight - m.clientHeight,
          hScroll: document.scrollingElement.scrollWidth - innerWidth,
          left: { plant: r('.hd .plant').left, cluster: circ[0].left, apps: apps[0].left, seg: r('#tabs').left, back: r('.c1 .wide').left, np: r('#np').left },
          npInner: [...document.querySelectorAll('#np > *')].filter((e) => e.getBoundingClientRect().width > 0)[0].getBoundingClientRect().left - r('#np').left,
          tabs: [...document.querySelectorAll('#tabs button')].map((b) => ({ arg: b.dataset.arg, visible: b.getBoundingClientRect().width > 0, w: Math.round(b.getBoundingClientRect().width) })),
          searchBtn: !!document.querySelector('[data-act="search"]'),
          right: { pow: r('.pow').right, cluster: circ[circ.length - 1].right, apps: apps[apps.length - 1].right, seg: r('#tabs').right, vol: r('#volb').right, np: r('#np').right },
          dpad: r('#dpad').width,
          appsOverflow: document.querySelector('#apps').scrollWidth - document.querySelector('#apps').clientWidth,
        };
      });
      ok(lay.docScroll <= 0 && lay.mainScroll <= 0 && lay.hScroll <= 0, `no page scroll (doc ${lay.docScroll}, main ${lay.mainScroll}, h ${lay.hScroll})`);
      const L = lay.shell.left + 16;
      const R = lay.shell.right - 16;
      ok(Object.values(lay.left).every((x) => Math.abs(x - L) < 1), `left edges at ${L}: ${JSON.stringify(lay.left)}`);
      ok(Math.abs(lay.npInner - 16) < 1, `now-playing content 16px from the card edge (${lay.npInner})`);
      ok(lay.tabs.map((t) => t.arg).join() === 'buttons,touch,mini' && lay.tabs.every((t) => t.visible), `three tabs incl. Mini TV with default options: ${JSON.stringify(lay.tabs)}`);
      ok(new Set(lay.tabs.map((t) => t.w)).size === 1, 'tabs equally wide');
      ok(!lay.searchBtn, 'no Search button (now-playing card takes the row)');
      ok(Math.abs(lay.right.np - (lay.shell.right - 16)) < 1, 'now-playing card reaches the right edge');
      ok(Object.values(lay.right).every((x) => Math.abs(x - R) < 1), `right edges at ${R}: ${JSON.stringify(lay.right)}`);
      ok(lay.shell.left === 0 && lay.shell.right === w, `fills the full width (shell ${lay.shell.left}-${lay.shell.right}, scale ${lay.scale})`);
      ok(lay.appsOverflow <= 0, `app row fits (${lay.appsOverflow})`);
      ok(lay.lastApp === 'apps', `All apps is the last button in the row (${lay.lastApp})`);
      ok(lay.dpad >= 0.8 * (R - L), `D-pad ${Math.round(lay.dpad)}px fills the width (${Math.round(R - L)})`);

      // volume: buttons by default, the slider stays in the page but hidden
      ok((await page.isHidden('#vol')) && (await page.isVisible('#volb')), 'volume shows - and + buttons, slider hidden');

      // keyboard: layout never moves, top bar shows the text, back only closes the keyboard
      const geo = () =>
        page.evaluate(() => {
          const q = (s) => {
            const b = document.querySelector(s).getBoundingClientRect();
            return [Math.round(b.top), Math.round(b.bottom), Math.round(b.width)];
          };
          return { back: q('.c1 .wide'), vol: q('#volb'), dpad: q('#dpad'), np: q('#np'), hd: q('.hd') };
        });
      const g0 = await geo();
      ok(g0.np[1] <= h && g0.back[1] <= h, `bottom rows on screen (${g0.np[1]} <= ${h})`);
      await page.click('[data-act="kbd"]');
      await page.waitForSelector('#kbo:not([hidden])');
      ok(await page.evaluate(() => document.activeElement.id === 'kb-in'), 'Keyboard button focuses the hidden input');
      ok(await page.isHidden('#layer'), 'no sheet for the keyboard');
      // a browser without overlays-content shrinks the window for the keyboard
      await page.setViewportSize({ width: w, height: h - 320 });
      await sleep(150);
      ok(JSON.stringify(await geo()) === JSON.stringify(g0), 'layout unchanged while the keyboard is up');
      mock.state.text = '';
      await page.keyboard.type('abc');
      await until(() => mock.state.text === 'abc', 'typed abc');
      ok((await page.textContent('#kbo-text')) === 'abc', 'top bar shows what is typed');
      const kbGeo = () =>
        page.evaluate(() => {
          const b = document.querySelector('#kbo-text');
          const box = b.getBoundingClientRect();
          const rg = document.createRange();
          const t = b.firstChild;
          rg.setStart(t, 0);
          rg.setEnd(t, 1);
          const first = rg.getBoundingClientRect();
          rg.setStart(t, t.length - 1);
          rg.setEnd(t, t.length);
          const last = rg.getBoundingClientRect();
          return { boxL: box.left, boxR: box.right, firstL: first.left, lastL: last.left, lastR: last.right, sl: b.scrollLeft, ovf: b.classList.contains('ovf') };
        });
      const k1 = await kbGeo();
      ok(Math.abs(k1.firstL - k1.boxL) < 1 && k1.sl === 0 && !k1.ovf, `typed text left-aligned where the placeholder was (${JSON.stringify(k1)})`);
      const longer = ' and a much longer sentence that cannot fit in the bar';
      await page.keyboard.type(longer);
      await until(() => mock.state.text.endsWith('the bar'), 'typed long text');
      const k2 = await kbGeo();
      ok(k2.ovf && k2.sl > 0 && k2.lastR <= k2.boxR + 1 && k2.lastL >= k2.boxL, `long text keeps its end visible (${JSON.stringify(k2)})`);
      for (let i = 0; i < longer.length; i++) await page.keyboard.press('Backspace');
      await until(() => mock.state.text === 'abc', 'deleted back to abc');
      const k3 = await kbGeo();
      ok(Math.abs(k3.firstL - k3.boxL) < 1 && k3.sl === 0 && !k3.ovf, 'short again: back on the left edge');
      const tvPresses = mock.pointerFrames.length;
      await page.goBack(); // Android back / back gesture
      await page.waitForSelector('#kbo', { state: 'hidden' });
      ok(mock.pointerFrames.length === tvPresses, 'back while typing only closes the keyboard (no key to the TV)');
      ok(await page.evaluate(() => document.activeElement.id !== 'kb-in'), 'input blurred');
      await page.setViewportSize({ width: w, height: h });
      await sleep(150);
      ok(JSON.stringify(await geo()) === JSON.stringify(g0), 'layout restored after closing (back)');
      await page.click('[data-act="kbd"]');
      await page.waitForSelector('#kbo:not([hidden])');
      await page.setViewportSize({ width: w, height: h - 320 });
      await page.click('[data-act="kb-close"]');
      await page.waitForSelector('#kbo', { state: 'hidden' });
      await page.setViewportSize({ width: w, height: h });
      await sleep(150);
      ok(JSON.stringify(await geo()) === JSON.stringify(g0), 'layout restored after closing (X)');
      ok((await page.evaluate(() => history.state)) === null, 'no leftover history entry');
      await shot('main');

      // D-pad tap, hold repeat, swipe, joystick
      let before = frames('UP');
      await page.click('#dpad .up');
      await until(() => frames('UP') === before + 1, 'UP tap');
      ok(true, 'UP tap sends one UP');
      const up = await page.locator('#dpad .up').boundingBox();
      before = frames('UP');
      await page.mouse.move(up.x + up.width / 2, up.y + up.height / 2);
      await page.mouse.down();
      await sleep(900);
      await page.mouse.up();
      await sleep(150);
      const n = frames('UP') - before;
      ok(n >= 4 && n <= 8, `hold UP 900ms repeats (${n} presses)`);
      const dp = await page.locator('#dpad').boundingBox();
      const b4 = { r: frames('RIGHT'), e: frames('ENTER'), l: frames('LEFT') };
      await page.mouse.move(dp.x + dp.width * 0.12, dp.y + dp.height / 2);
      await page.mouse.down();
      await page.mouse.move(dp.x + dp.width * 0.5, dp.y + dp.height / 2, { steps: 5 });
      await page.mouse.move(dp.x + dp.width * 0.85, dp.y + dp.height / 2, { steps: 5 });
      await page.mouse.up();
      await sleep(200);
      ok(frames('RIGHT') === b4.r + 1 && frames('ENTER') === b4.e && frames('LEFT') === b4.l, 'swipe right = one RIGHT, no click');

      // Joystick: hold + drag from anywhere on the D-pad (here: from OK)
      const cx = dp.x + dp.width / 2;
      const cy = dp.y + dp.height / 2;
      const cnt = () => ({ u: frames('UP'), d: frames('DOWN'), l: frames('LEFT'), r: frames('RIGHT'), e: frames('ENTER') });
      const diff = (a, b) => Object.fromEntries(Object.keys(a).map((k) => [k, b[k] - a[k]]));
      let c0 = cnt();
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx + 12, cy, { steps: 3 });
      await sleep(100);
      ok(diff(c0, cnt()).r === 0, 'joystick: nothing below the 24px threshold');
      await page.mouse.move(cx + 30, cy, { steps: 3 });
      await until(() => frames('RIGHT') === c0.r + 1, 'joystick first RIGHT');
      ok(true, 'joystick: first RIGHT sent at once past the threshold');
      ok(await page.evaluate(() => document.querySelector('#dpad').classList.contains('joy') && document.querySelector('#dpad .rt').classList.contains('on')), 'joystick: knob shown, RIGHT lit');
      await sleep(1000);
      const near = diff(c0, cnt()).r;
      ok(near >= 3 && near <= 5, `joystick near (30px, ~1.1s): slow repeat (${near} RIGHT)`);
      let c1 = cnt();
      await page.mouse.move(cx + dp.width * 0.42, cy, { steps: 3 });
      await sleep(1000);
      const far = diff(c1, cnt()).r;
      ok(far >= 7 && far > near, `joystick far: faster repeat (${far} RIGHT in 1s)`);
      c1 = cnt();
      await page.mouse.move(cx + 10, cy + dp.width * 0.3, { steps: 4 });
      await sleep(80);
      const sw = cnt();
      await sleep(700);
      const c2 = cnt();
      ok(c2.r === sw.r && diff(c1, c2).d >= 3, `joystick: switch to DOWN (${diff(c1, c2).d} DOWN, RIGHT stopped)`);
      ok(await page.evaluate(() => document.querySelector('#dpad .dn').classList.contains('on') && !document.querySelector('#dpad .rt').classList.contains('on')), 'joystick: DOWN lit after the switch');
      await page.mouse.move(cx + 4, cy + 4, { steps: 3 });
      await sleep(80);
      const dz = cnt();
      await sleep(500);
      ok(JSON.stringify(dz) === JSON.stringify(cnt()), 'joystick: back in the dead zone pauses');
      await page.mouse.move(cx - dp.width * 0.3, cy, { steps: 3 });
      await until(() => frames('LEFT') > dz.l, 'joystick LEFT');
      await page.mouse.up();
      await sleep(80);
      const rel = cnt();
      await sleep(600);
      ok(JSON.stringify(rel) === JSON.stringify(cnt()), 'joystick: release stops');
      ok(cnt().e === c0.e, 'joystick: no OK after a drag (started on OK)');
      ok(await page.evaluate(() => !document.querySelector('#dpad').classList.contains('joy') && !document.querySelector('#dpad .on')), 'joystick: knob and highlight gone after release');
      c0 = cnt();
      await page.click('#dpad .ok');
      await page.click('#dpad .lf');
      await sleep(250);
      const tp = diff(c0, cnt());
      ok(tp.e === 1 && tp.l === 1 && tp.r === 0 && tp.u === 0 && tp.d === 0, 'after the joystick, taps still send one OK / one LEFT');

      // tabs
      await page.click('#tabs [data-arg="touch"]');
      ok(await page.isVisible('#pad'), 'touchpad tab');
      const pad = await page.locator('#pad').boundingBox();
      const moves = mock.pointerFrames.length;
      await page.mouse.move(pad.x + 60, pad.y + 100);
      await page.mouse.down();
      await page.mouse.move(pad.x + 160, pad.y + 150, { steps: 6 });
      await page.mouse.up();
      await until(() => mock.pointerFrames.slice(moves).some((f) => f.startsWith('type:move')), 'touchpad move');
      ok(true, 'touchpad drag moves the pointer');
      if (w === 360) await shot('touchpad');
      const shotBefore = reqs('tv/executeOneShot');
      await page.click('#tabs [data-arg="mini"]');
      ok(await page.isVisible('#mini'), 'mini TV tab');
      await until(() => reqs('tv/executeOneShot') > shotBefore, 'capture started');
      await page.waitForSelector('#mini-msg:not([hidden])');
      ok(/Getting the picture|black/.test(await page.textContent('#mini-msg')), 'mini TV says something while the first frame loads');
      await page.waitForFunction(() => /black/.test(document.querySelector('#mini-msg').textContent)).catch(() => {});
      ok(/black/.test(await page.textContent('#mini-msg')), `black picture explained: "${await page.textContent('#mini-msg')}"`);
      await page.click('#tabs [data-arg="buttons"]');
      await sleep(400);
      const after = reqs('tv/executeOneShot');
      await sleep(800);
      ok(reqs('tv/executeOneShot') === after, 'leaving mini TV stops capture');
      ok(await page.isVisible('[data-act="key"][data-arg="BACK"]'), 'Back visible');

      // Netflix flow
      await page.click('.appb[data-arg="netflix"]');
      await until(() => mock.state.appId === 'netflix', 'netflix launched');
      await page.waitForSelector('.appb.cur[data-arg="netflix"]');
      ok((await page.textContent('#np-title')) === 'Netflix', 'now playing shows Netflix');
      // a TV text field gets focus (e.g. the app's search box): the keyboard pops up by itself
      mock.keyboard(true);
      await page.waitForSelector('#kbo:not([hidden])');
      ok(true, 'keyboard bar opened by itself');
      ok(await page.evaluate(() => document.activeElement.id === 'kb-in'), 'input focused');
      if (w === 412) await shot('keyboard');
      mock.state.text = '';
      await page.keyboard.type('dune');
      await until(() => mock.state.text === 'dune', 'typed dune');
      ok(true, 'typing reaches the TV');
      const enters = reqs('com.webos.service.ime/sendEnterKey');
      await page.keyboard.press('Enter');
      await until(() => reqs('com.webos.service.ime/sendEnterKey') === enters + 1, 'enter');
      await page.waitForSelector('#kbo', { state: 'hidden' });
      ok(true, 'Enter sent and keyboard closed');
      const okb = frames('ENTER');
      await page.click('#dpad .ok');
      await until(() => frames('ENTER') === okb + 1, 'OK');
      ok(true, 'OK sends ENTER');
      await page.click('#np-pp');
      await until(() => mock.state.playState === 'paused', 'unknown state: first tap pauses');
      await page.waitForFunction(() => document.querySelector('#np-sub').textContent === 'Paused');
      await page.click('#np-pp');
      await until(() => mock.state.playState === 'playing', 'play');
      await page.waitForFunction(() => document.querySelector('#np-sub').textContent === 'Playing');
      ok((await page.getAttribute('#np-pp', 'aria-label')) === 'Pause' && (await page.innerHTML('#np-pp')).includes('#i-pause'), 'shows Playing with the pause icon');
      ok(await page.isVisible('#np-dot'), 'pulsing dot');
      mock.keyboard(false);
      await sleep(200);
      mock.keyboard(true);
      await page.waitForSelector('#kbo:not([hidden])');
      mock.keyboard(false);
      await page.waitForSelector('#kbo', { state: 'hidden' });
      ok(true, 'keyboard bar closes when the TV field closes');
      await page.click('#tabs [data-arg="mini"]');
      await page.waitForFunction(() => /Netflix blocks screenshots/.test(document.querySelector('#mini-msg').textContent));
      ok(true, 'DRM explanation for Netflix in mini TV');
      await page.click('#tabs [data-arg="buttons"]');

      // music: skip buttons
      mock.setApp('spotify-beehive');
      await page.waitForSelector('#np-next:not([hidden])');
      ok(await page.isVisible('#np-prev'), 'skip buttons for Spotify');
      const chUp = frames('CHANNELUP');
      await page.click('#np-next');
      await until(() => frames('CHANNELUP') === chUp + 1, 'next');
      ok(true, 'next track = CHANNELUP (not a seek)');
      // Spotify reports no play state: the button still toggles and shows pause while playing
      mock.silentMedia = true;
      await page.click('#np-pp');
      await page.waitForFunction(() => document.querySelector('#np-pp').getAttribute('aria-label') === 'Play');
      await page.click('#np-pp');
      await page.waitForFunction(() => document.querySelector('#np-pp').getAttribute('aria-label') === 'Pause');
      ok((await page.innerHTML('#np-pp')).includes('#i-pause'), 'Spotify: play/pause toggles and shows the pause icon');
      mock.silentMedia = false;
      mock.setApp('netflix');
      await page.waitForSelector('#np-next', { state: 'hidden' });

      // volume buttons: tap = one step, hold = repeat, mute shows on the pill
      mock.answer('audio/setVolume', { volume: 20 });
      await until(() => mock.state.volume === 20, 'volume 20');
      await page.click('#volb [data-vol="up"]');
      await until(() => mock.state.volume === 21, 'tap + = up');
      await page.click('#volb [data-vol="down"]');
      await until(() => mock.state.volume === 20, 'tap - = down');
      ok(true, '- and + step the volume once per tap');
      const volPlus = await page.locator('#volb [data-vol="up"]').boundingBox();
      await page.mouse.move(volPlus.x + volPlus.width / 2, volPlus.y + volPlus.height / 2);
      await page.mouse.down();
      await sleep(1000);
      await page.mouse.up();
      const held = mock.state.volume;
      await sleep(400);
      ok(held >= 23 && mock.state.volume === held, `holding + repeats and stops on release (20 -> ${held})`);
      await page.click('#mute');
      await until(() => mock.state.muted === true, 'muted');
      await page.waitForSelector('#volb.muted');
      ok((await page.getAttribute('#mute', 'aria-pressed')) === 'true', 'mute shows muted state');
      await page.click('#mute');
      await until(() => mock.state.muted === false, 'unmuted');

      // volume_control: slider brings the old slider back (drag, tap ends, fill)
      if (w === 412) {
        config.volume_control = 'slider';
        await page.reload();
        await page.waitForSelector('#vol:not([hidden])');
        ok(await page.isHidden('#volb'), 'option slider: slider shown, buttons hidden');
      // volume 0: no fill at all; 3: a fill again
      mock.answer('audio/setVolume', { volume: 0 });
      await page.waitForFunction(() => document.querySelector('#vol .vn').textContent === '0');
      const fill0 = await page.evaluate(() => {
        const f = document.querySelector('#vol .fill');
        const cs = getComputedStyle(f);
        return { vis: cs.visibility, clip: cs.clipPath, zero: document.querySelector('#vol').classList.contains('zero') };
      });
      ok(fill0.zero && fill0.vis === 'hidden' && /inset\(0px 100%/.test(fill0.clip), `volume 0 shows no fill (${JSON.stringify(fill0)})`);
      mock.answer('audio/setVolume', { volume: 3 });
      await page.waitForFunction(() => document.querySelector('#vol .vn').textContent === '3');
      const fill3 = await page.evaluate(() => {
        const cs = getComputedStyle(document.querySelector('#vol .fill'));
        return { vis: cs.visibility, clip: cs.clipPath };
      });
      ok(fill3.vis === 'visible' && /inset\(0px 97%/.test(fill3.clip), `volume 3 fills 3% (${JSON.stringify(fill3)})`);
      mock.answer('audio/setVolume', { volume: 20 });
      await page.waitForFunction(() => document.querySelector('#vol .vn').textContent === '20');
      const v = await page.locator('#vol').boundingBox();
      await page.mouse.move(v.x + v.width / 2, v.y + v.height / 2);
      await page.mouse.down();
      await page.mouse.move(v.x + v.width / 2 + v.width * 0.4, v.y + v.height / 2, { steps: 8 });
      await page.mouse.up();
      await until(() => mock.state.volume === 40, `volume drag to 40 (is ${mock.state.volume})`);
      ok(true, 'volume drag sets 40 on the TV');
      await page.mouse.click(v.x + v.width - 20, v.y + v.height / 2);
      await until(() => mock.state.volume === 41, 'tap right end = up');
      await page.mouse.click(v.x + 20, v.y + v.height / 2);
      await until(() => mock.state.volume === 40, 'tap left end = down');
      await page.mouse.click(v.x + v.width / 2, v.y + v.height / 2);
      await sleep(300);
      ok(mock.state.volume === 40, 'volume ends step, middle tap does nothing');

        config.volume_control = 'buttons';
        await page.reload();
        await page.waitForSelector('#volb:not([hidden])');
      }

      // More sheet
      await page.click('[data-act="sheet"][data-arg="more"]');
      await page.waitForSelector('#sheet-more:not([hidden])');
      const heads = await page.$$eval('#more-body h4', (hs) => hs.map((x) => x.textContent));
      ok(['Playback', 'Numbers', 'Channels and guide', 'Colour keys', 'TV', 'While watching', 'Inputs', 'Home Assistant', 'Theme'].every((x) => heads.includes(x)), `More sections: ${heads.join(', ')}`);
      ok(!(await page.$('#more-body [data-arg="POWER"]')), 'no power key in More');
      ok(heads.includes('This TV') && /a8:23:fe:01:02:03 · detected/.test(await page.textContent('#more-body .info')), `This TV shows the Wake-on-LAN MAC: "${await page.textContent('#more-body .info')}"`);
      if (w === 390) await shot('more');
      await page.click('#more-body [data-arg="RED"]');
      await until(() => frames('RED') > 0, 'red');
      ok(true, 'colour key sends RED');
      // error toast: make the TV refuse input switching
      const orig = mock.answer.bind(mock);
      mock.answer = (uri, p) => (uri === 'tv/switchInput' ? null : orig(uri, p));
      await page.click('#more-body [data-act="input"]');
      await page.waitForSelector('#toast.show');
      ok(/404|no such/.test(await page.textContent('#toast')), `error toast: "${await page.textContent('#toast')}"`);
      mock.answer = orig;
      // theme control
      await page.click('[data-act="sheet"][data-arg="more"]');
      await page.click('#more-body [data-act="theme"][data-arg="dark"]');
      ok((await page.getAttribute('html', 'data-theme')) === 'dark', 'Theme: Dark');
      await page.click('#more-body [data-act="theme"][data-arg="light"]');
      ok((await page.getAttribute('html', 'data-theme')) === 'light', 'Theme: Light');
      await page.click('#more-body [data-act="theme"][data-arg="auto"]');
      await page.click('#sheet-more [data-act="close"]');
      // all apps sheet
      await page.click('[data-act="sheet"][data-arg="apps"]');
      const nApps = await page.$$eval('#apps-body .appb', (b) => b.length);
      ok(nApps >= 6, `All apps lists ${nApps}`);
      await page.click('#apps-body .appb[data-arg="com.disney.disneyplus-prod"]');
      await until(() => mock.state.appId === 'com.disney.disneyplus-prod', 'disney launched');
      ok(await page.isHidden('#layer'), 'launch from All apps closes the sheet');

      // fallback tiles: mock icons are not real PNGs
      ok((await page.$$('#apps .art img')).length === 0 && (await page.textContent('#apps .appb[data-arg="netflix"] .art')).trim() === 'N', 'broken icons fall back to initials');

      if (w === 390) {
        // movie mode (fake Home Assistant) -> dark in Auto
        haStates['input_boolean.movie_mode'] = 'on';
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark', null, { timeout: 3000 });
        ok(true, 'movie mode on -> dark (Auto)');
        mock.setPlay('playing');
        await page.waitForFunction(() => document.querySelector('#np-sub').textContent === 'Playing');
        await shot('dark');
        haStates['input_boolean.movie_mode'] = 'off';
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, { timeout: 3000 });
        ok(true, 'movie mode off -> light');
      }

      // TV off -> power screen
      mock.offline = true;
      mock.dropAll();
      await page.waitForSelector('#off:not([hidden])', { timeout: 5000 });
      ok((await page.textContent('#off-h')) === 'TV is off' && (await page.isVisible('#bigpow')), 'off screen with big power button');
      await shot('off');
      const wakes = [];
      tv.wake = async (macs, opts) => {
        wakes.push({ macs, opts });
        return { macs, targets: ['255.255.255.255', '192.168.1.255', opts.host], ports: [9, 7], rounds: 5, sent: 30, errors: [] };
      };
      await page.click('#bigpow');
      await page.waitForFunction(() => /Wake signal sent to a8:23:fe:01:02:03/.test(document.querySelector('#off-p').textContent));
      ok((await page.textContent('#off-h')) === 'Turning on…' && wakes.length === 1 && wakes[0].macs[0] === 'a8:23:fe:01:02:03', `power on: "Turning on…" + WoL to the detected MAC (${JSON.stringify(wakes[0]?.macs)})`);
      if (w === 412) await shot('turning-on');
      // after 3 s the remote shows anyway, with the status chip saying the TV isn't confirmed yet
      await page.waitForSelector('#main:not([data-off])', { timeout: 5000 });
      ok((await page.getAttribute('#tvst', 'data-st')) === 'wait' && (await page.textContent('#tvst')) === 'Turning on…', 'remote shows after 3 s while turning on (chip: Turning on…)');
      if (w === 412) await shot('turning-on-remote');
      mock.offline = false;
      await page.waitForFunction(() => document.querySelector('#tvst').dataset.st === 'on', null, { timeout: 8000 });
      await page.waitForSelector('#main:not([data-off])', { timeout: 8000 });
      ok(true, 'remote returns when the TV is back');

      ok(errors.length === 0, `no JS errors ${errors.length ? JSON.stringify(errors) : ''}`);
      await ctx.close();
    }

    // server down
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    await page.goto(url);
    await page.waitForSelector('#main:not([data-off])');
    for (const c of srv.clients) c.terminate();
    srv.server.close();
    srv.wss.close();
    await page.waitForFunction(() => /Can't reach the remote/.test(document.querySelector('#off-h').textContent), null, { timeout: 5000 });
    ok(true, 'server down screen');
    await ctx.close();
  } finally {
    await browser.close();
    srv.server.close();
    tv.stop();
    capture.unwatch?.('x');
    await mock.stop();
  }
  console.log(failures ? `\n${failures} FAILED` : '\nall ok');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
