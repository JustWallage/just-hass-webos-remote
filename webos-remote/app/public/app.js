// Phone UI for the webOS remote add-on. core.js owns the protocol and gestures; this file renders.
import { createRemote, attachTouchpad, attachVolume, attachKeyboard, attachMiniTv, DRM_APPS, buzz } from './core.js';

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const ic = (name, cls = '') => `<svg class="i ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const ls = {
  get(k, d) {
    try {
      return localStorage.getItem(`remote.${k}`) ?? d;
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(`remote.${k}`, v);
    } catch {
      /* private mode */
    }
  },
};

const remote = createRemote();
const S = remote.store;
let gotHello = false;

/* ---------- app tiles ---------- */
const TILE_COLOURS = ['#7d2020', '#b13b2a', '#86395a', '#c0652b', '#2d6845', '#2c3c78', '#245e78', '#3d4a6b', '#b5651f', '#6b5a1e', '#3e5c76', '#4b5a3a'];
const KNOWN = [
  [/netflix/i, '#7d2020'],
  [/youtube/i, '#b13b2a'],
  [/videoland/i, '#86395a'],
  [/npo/i, '#c0652b'],
  [/spotify/i, '#2d6845'],
  [/disney/i, '#2c3c78'],
  [/prime|amazon/i, '#245e78'],
];
function tileColour(app) {
  const key = `${app.id} ${app.title || ''}`;
  const hit = KNOWN.find(([re]) => re.test(key));
  if (hit) return hit[1];
  let h = 0;
  for (const ch of app.id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return TILE_COLOURS[h % TILE_COLOURS.length];
}
function initials(title) {
  const words = String(title || '?').trim().split(/\s+/);
  const first = words[0];
  if (/^[A-Z0-9+]{2,3}$/.test(first)) return first;
  const caps = first.match(/[A-Z]/g) || [];
  if (words.length === 1 && caps.length >= 2 && caps.length <= 3) return caps.join('');
  if (words.length > 1) return (words[0][0] + words[1][0]).toUpperCase();
  return (first.replace(/[^\p{L}\p{N}]/gu, '')[0] || '?').toUpperCase() + (first.endsWith('+') ? '+' : '');
}
const art = (app) =>
  `<span class="art" style="--c:${tileColour(app)}"><b aria-hidden="true">${esc(initials(app.title))}</b>${app.icon ? `<img src="${esc(app.icon)}" alt="" loading="lazy" draggable="false">` : ''}</span>`;
// A broken icon falls back to the initial tile underneath.
document.addEventListener('error', (e) => e.target.tagName === 'IMG' && e.target.closest('.art') && e.target.remove(), true);

const isHome = (id) => !id || /com\.webos\.app\.(full)?home|launcher|^nl\.just\.home$/i.test(id);

function renderApps() {
  const { favorites } = remote.orderedApps();
  // One row that never scrolls: up to five favourites, All apps at the right end.
  const shown = favorites.slice(0, 5);
  $('#apps').style.setProperty('--n', Math.max(5, shown.length + 1));
  $('#apps').innerHTML =
    shown
      .map((a) => `<button type="button" class="appb" data-act="app" data-arg="${esc(a.id)}">${art(a)}<span class="nm">${esc(a.title)}</span></button>`)
      .join('') +
    `<button type="button" class="appb" data-act="sheet" data-arg="apps"><span class="art all">${ic('grid')}</span><span class="nm">All apps</span></button>`;
  markCurrentApp();
}
function markCurrentApp() {
  for (const b of document.querySelectorAll('.appb[data-act="app"]')) {
    const cur = b.dataset.arg === S.state.appId;
    b.classList.toggle('cur', cur);
    if (cur) b.setAttribute('aria-current', 'true');
    else b.removeAttribute('aria-current');
  }
}

/* ---------- off / pairing / server down ---------- */
let waking = 0;
// power on in progress: null | { phase: 'sending' | 'waiting' | 'failed' | 'error', mac, error }
let wake = null;
let wasOn = false;
// Off screen: ask the add-on every PROBE_MS whether the TV came on (Magic Remote, wake signal).
// The remote only comes back once the add-on has actually heard from the TV.
const PROBE_MS = 2000;
let probeTimer = 0;
function setProbing(on) {
  if (on && !probeTimer) {
    remote.probe();
    probeTimer = setInterval(() => document.visibilityState === 'visible' && remote.probe(), PROBE_MS);
  } else if (!on && probeTimer) {
    clearInterval(probeTimer);
    probeTimer = 0;
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && probeTimer) remote.probe();
});
// Power off tapped: show the off screen at once; the add-on confirms within a few seconds. If the
// TV is somehow still on after that, the remote comes back.
let offTapped = 0;
// Power on tapped: the TV needs ~5 s to boot and the add-on may need longer to hear from it, so the
// remote shows after WAKE_SHOW_MS anyway (the status chip says the TV isn't confirmed yet). If the
// TV still hasn't answered after WAKE_GIVEUP_MS, back to the off screen.
const WAKE_SHOW_MS = 3000;
const WAKE_GIVEUP_MS = 120000;
let wakeAt = 0;
let wakeTimers = [];
function assumeOn() {
  if (!wake || !wakeAt) return false;
  const t = Date.now() - wakeAt;
  return t >= WAKE_SHOW_MS && t < WAKE_GIVEUP_MS;
}
function endWake() {
  clearTimeout(waking);
  waking = 0;
  wake = null;
  wakeAt = 0;
  wakeTimers.forEach(clearTimeout);
  wakeTimers = [];
}
function renderMode() {
  let m = !gotHello && S.server !== 'down' ? 'connecting' : remote.mode();
  if (m === 'on' && offTapped && Date.now() - offTapped < 6000) m = 'off';
  else if (m !== 'on') offTapped = 0;
  setProbing(m === 'off');
  if (wakeAt && Date.now() - wakeAt >= WAKE_GIVEUP_MS && m !== 'on') endWake();
  const assumed = m === 'off' && assumeOn();
  renderStatus(m, assumed);
  if (assumed) m = 'on';
  const on = m === 'on';
  const main = $('#main');
  const offVol = true; // volume is what you usually open the remote for: every screen has it
  main.toggleAttribute('data-off', !on);
  main.toggleAttribute('data-offvol', !on && offVol);
  $('#off').hidden = on;
  // keep the off screen's content clear of the volume pill
  $('#off').style.paddingBottom = !on && offVol ? `${Math.max(24, $('.shell').getBoundingClientRect().bottom - $('#volb').getBoundingClientRect().top + 12)}px` : '';
  document.body.dataset.mode = m;
  if (on) {
    if (!wasOn) requestAnimationFrame(() => fit());
    wasOn = true;
    if (!assumed) endWake();
    $('#bigpow').classList.remove('wait');
    return;
  }
  wasOn = false;
  if (kbOpen) closeKeyboard();
  if (m !== 'pairing' && S.sheet) closeSheet();
  const offTxt = !wake
    ? ['TV is off', 'Tap to turn it on.']
    : wake.phase === 'sending'
      ? ['Turning on…', 'Sending the wake signal.']
      : wake.phase === 'waiting'
        ? ['Turning on…', `Wake signal sent to ${wake.mac}. Waiting for the TV to answer…`]
        : wake.phase === 'failed'
          ? ["The TV hasn't answered yet", `Sent the wake signal to ${wake.mac}. Still watching for the TV. ${WAKE_HINT} Tap to send it again.`]
          : ["Couldn't send the wake signal", `${wake.error}. Tap to try again.`];
  $('#bigpow').classList.toggle('wait', m === 'off' && !!wake && (wake.phase === 'sending' || wake.phase === 'waiting'));
  const txt = {
    connecting: ['Connecting…', ''],
    off: offTxt,
    pairing: ['Accept the connection prompt on the TV', S.state.pairingError || 'Use the Magic Remote to accept it. This is needed only once.'],
    'server-down': ["Can't reach the remote (Home Assistant add-on)", 'Retrying… Check that this phone is on the home Wi‑Fi.'],
  }[m];
  $('#off-h').textContent = txt[0];
  $('#off-p').textContent = txt[1];
  $('#off-ic').hidden = m !== 'server-down';
  $('#bigpow').hidden = m === 'connecting';
}

/* Status chip under the title: what the add-on sees, so the remote can show before it's confirmed. */
function renderStatus(m, assumed) {
  const el = $('#tvst');
  if (!el) return;
  let st = 'off';
  let txt = 'TV off · tap to turn on';
  if (m === 'on') {
    st = 'on';
    txt = S.state.power === 'screen_off' ? 'TV on · screen off' : 'TV on';
  } else if (assumed && (wake.phase === 'sending' || wake.phase === 'waiting')) {
    st = 'wait';
    txt = 'Turning on…';
  } else if (assumed && wake.phase === 'failed') {
    st = 'bad';
    txt = 'TV not answering · tap to retry';
  } else if (assumed && wake.phase === 'error') {
    st = 'bad';
    txt = 'Wake signal failed · tap to retry';
  }
  el.dataset.st = st;
  el.disabled = st === 'on';
  el.setAttribute('aria-label', txt);
  $('.tvst-t', el).textContent = txt;
}

/* ---------- power on (Wake-on-LAN) ---------- */
const WAKE_HINT = 'On the TV: All Settings > Connection > Mobile Connection Management > TV On With Mobile > Turn on via Wi-Fi must be on (also when the TV is on a cable).';
function powerOn() {
  clearTimeout(waking);
  wake = { phase: 'sending' };
  if (!wakeAt) {
    wakeAt = Date.now();
    wakeTimers = [setTimeout(renderMode, WAKE_SHOW_MS + 20), setTimeout(renderMode, WAKE_GIVEUP_MS + 20)];
  }
  renderMode();
  remote
    .send({ type: 'power', action: 'on' })
    .then((r) => {
      if (!wake) return;
      if (r?.method !== 'wol') return; // screen was only off: it comes back by itself
      wake = { phase: 'waiting', mac: r.mac };
      renderMode();
      waking = setTimeout(() => {
        wake = { phase: 'failed', mac: r.mac };
        renderMode();
      }, 25000);
    })
    .catch((err) => {
      wake = { phase: 'error', error: err.message };
      renderMode();
    });
}

/* ---------- top buttons, now playing ---------- */
function renderMovie() {
  const b = $('#movie');
  b.hidden = !S.features.movieMode;
  const on = !!S.ambient?.movieMode;
  b.setAttribute('aria-pressed', String(on));
  $('.circ', b).classList.toggle('on', on);
}
function renderState() {
  const s = S.state;
  renderMode();
  // Mute sits in the middle of the volume pill. With the Sharp the TV never reports muted (the add-on
  // presses the speakers' own mute toggle), so the icon only shows a mute the TV itself knows about.
  $('#mute').setAttribute('aria-pressed', String(!!s.muted));
  renderMovie();
  // Top row: Screen off, or Screen on while the screen is off.
  const scr = $('#scr');
  const screenOff = s.power === 'screen_off';
  scr.dataset.arg = screenOff ? 'screenOn' : 'screenOff';
  $('use', scr).setAttribute('href', screenOff ? '#i-tv' : '#i-screenoff');
  $('.lbl', scr).textContent = screenOff ? 'Screen on' : 'Screen off';
  markCurrentApp();
  if (!volCtl.dragging()) drawVolume(s.volume, !!s.muted);
  volBtns.classList.toggle('muted', !!s.muted);
  renderNowPlaying();
  syncKeyboard();
  if (tab === 'mini') renderMini();
}

function renderNowPlaying() {
  const s = S.state;
  const home = isHome(s.appId);
  const tvApp = s.appKind === 'tv';
  const music = s.appKind === 'music';
  const title = home ? 'Home screen' : tvApp ? 'TV' : s.appTitle || remote.appTitle(s.appId);
  const app = S.apps.find((a) => a.id === s.appId);
  let artHtml = '';
  if (home || tvApp) artHtml = `<span class="art" style="--c:var(--icbg);color:var(--icfg)">${ic(home ? 'home' : 'tv')}</span>`;
  else if (!music) artHtml = art(app || { id: s.appId || 'x', title, icon: null });
  const npArt = $('#np-art');
  if (npArt.dataset.key !== `${s.appId}|${music}|${!!app}`) {
    npArt.innerHTML = artHtml;
    npArt.dataset.key = `${s.appId}|${music}|${!!app}`;
  }
  npArt.hidden = !artHtml;
  $('#np-title').textContent = title;
  const play = s.playState === 'playing' ? 'Playing' : s.playState === 'paused' ? 'Paused' : '';
  const what = s.mediaTitle || s.channel || '';
  let sub = [play, what].filter(Boolean).join(' · ');
  if (s.power === 'screen_off') sub = ['Screen off', sub].filter(Boolean).join(' · ');
  $('#np-sub').textContent = sub;
  $('#np-sub').hidden = !sub;
  const dot = $('#np-dot');
  dot.hidden = !s.playState;
  dot.classList.toggle('pz', s.playState === 'paused');
  const pp = $('#np-pp');
  const playing = s.playState === 'playing';
  const ppKey = playing ? 'pause' : 'play';
  if (pp.dataset.icon !== ppKey) {
    pp.innerHTML = ic(ppKey);
    pp.dataset.icon = ppKey;
  }
  pp.setAttribute('aria-label', playing ? 'Pause' : s.playState === 'paused' ? 'Play' : 'Play or pause');
  $('#np-prev').hidden = !music;
  $('#np-next').hidden = !music;
}

/* ---------- volume ---------- */
const volEl = $('#vol');
const volMax = () => S.state.volumeMax || 100;
function drawVolume(v, muted) {
  const has = typeof v === 'number';
  const max = volMax();
  volEl.style.setProperty('--p', has ? Math.round((v / max) * 1000) / 10 : 0);
  volEl.setAttribute('aria-valuemax', max);
  volEl.classList.toggle('zero', !has || v <= 0);
  volEl.classList.toggle('muted', muted);
  for (const n of volEl.querySelectorAll('.vn')) n.textContent = muted ? 'Muted' : has ? v : '–';
  volEl.setAttribute('aria-valuenow', has ? v : 0);
  volEl.setAttribute('aria-valuetext', muted ? `Muted, volume ${has ? v : 'unknown'}` : has ? String(v) : 'unknown');
}
const volCtl = attachVolume(volEl, remote, {
  // TV speakers: 0-100, half the scale per slider width. Speakers with a few dozen steps: the whole
  // scale over the width, so the fill under your finger matches the level.
  max: volMax,
  range: () => (S.state.volumeSource === 'speakers' ? volMax() : 50),
  render: (v) => drawVolume(v, false),
  onTap: (f) => {
    // ends step the volume, the middle mutes (like the − / + pill)
    if (f < 0.28) remote.volume('down');
    else if (f > 0.72) remote.volume('up');
    else remote.volume('mute');
    buzz();
  },
});
volEl.addEventListener('keydown', (e) => {
  const dir = { ArrowUp: 'up', ArrowRight: 'up', ArrowDown: 'down', ArrowLeft: 'down' }[e.key];
  if (!dir) return;
  e.preventDefault();
  remote.volume(dir);
});

/* Volume buttons (default; option volume_control: slider brings the slider above back). The TV
 * refuses volume while it sends sound out over optical, but its volume daemon still hears the
 * request and steps the Sharp, so - and + keep going to the TV: they follow whatever the TV outputs.
 * Tap = one step, hold = repeat (the IR board queues the steps). */
const volBtns = $('#volb');
const VOL_HOLD_DELAY = 400;
const VOL_HOLD_EVERY = 160;
let volHold = 0;
let volRepeat = 0;
const volStop = () => {
  clearTimeout(volHold);
  clearInterval(volRepeat);
  volHold = volRepeat = 0;
  for (const b of volBtns.querySelectorAll('.vb.on')) b.classList.remove('on');
};
const volStep = (dir) => {
  // The pill also shows while the page is still connecting: then the add-on gets it over plain HTTP.
  if (gotHello && S.server !== 'down') remote.volume(dir);
  else fetch('api/command', { method: 'POST', body: JSON.stringify({ type: 'volume', action: dir }) }).catch(() => {});
  buzz();
};
volBtns.addEventListener('pointerdown', (e) => {
  const b = e.target.closest('.vb');
  if (!b || e.button > 0) return;
  e.preventDefault();
  try {
    b.setPointerCapture(e.pointerId);
  } catch {
    /* synthetic events */
  }
  volStop();
  b.classList.add('on');
  const dir = b.dataset.vol;
  volStep(dir);
  volHold = setTimeout(() => {
    volRepeat = setInterval(() => volStep(dir), VOL_HOLD_EVERY);
  }, VOL_HOLD_DELAY);
});
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) volBtns.addEventListener(ev, volStop);
volBtns.addEventListener('click', (e) => {
  // keyboard / screen reader activation (pointer presses already sent their step on pointerdown)
  const b = e.target.closest('.vb');
  if (b && e.detail === 0) volStep(b.dataset.vol);
});
volBtns.addEventListener('contextmenu', (e) => e.preventDefault());
function renderVolumeControl() {
  const slider = !!S.features.volumeSlider;
  volEl.hidden = !slider;
  volBtns.hidden = slider;
  if (slider) volStop();
}

/* ---------- D-pad: tap, hold-to-repeat, and joystick drag ----------
 * Tap an arrow or OK: one key. Hold an arrow still: repeat. Touch anywhere on the D-pad and drag
 * past JOY_START px: joystick. The dominant axis picks the arrow, one press goes out at once and it
 * repeats while held, faster the further you drag; changing direction switches, back inside the
 * dead zone pauses, release stops. A drag never sends OK. */
const dpad = $('#dpad');
const knob = document.createElement('div');
knob.className = 'knob';
knob.setAttribute('aria-hidden', 'true');
dpad.append(knob);
const JOY_START = 24; // px from the touch point before the drag becomes a joystick
const JOY_SLOW = 350; // ms between presses just past the threshold
const JOY_FAST = 100; // ms between presses at full deflection
const HOLD_DELAY = 350;
const HOLD_EVERY = 120;
const ARROW = { UP: '.up', DOWN: '.dn', LEFT: '.lf', RIGHT: '.rt' };
let g = null; // the active gesture
let lastPointerUp = 0;
const joyDir = (dx, dy, cur) => {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  // A little hysteresis so a drag along the diagonal doesn't flicker between two arrows.
  if (cur === 'LEFT' || cur === 'RIGHT') {
    if (ay <= ax * 1.15) return dx > 0 ? 'RIGHT' : 'LEFT';
  } else if (cur === 'UP' || cur === 'DOWN') {
    if (ax <= ay * 1.15) return dy > 0 ? 'DOWN' : 'UP';
  }
  return ax > ay ? (dx > 0 ? 'RIGHT' : 'LEFT') : dy > 0 ? 'DOWN' : 'UP';
};
const lightArrow = (dir) => {
  for (const [d, sel] of Object.entries(ARROW)) $(sel, dpad).classList.toggle('on', d === dir);
};
const clearTimers = () => {
  clearTimeout(g?.hold);
  clearInterval(g?.repeat);
  clearTimeout(g?.joyTimer);
  if (g) g.hold = g.repeat = g.joyTimer = 0;
};
const joyInterval = () => {
  const reach = Math.max(40, dpad.clientWidth * 0.32);
  const f = Math.min(1, Math.max(0, (g.dist - JOY_START) / reach));
  return Math.round(JOY_SLOW - f * (JOY_SLOW - JOY_FAST));
};
const joyPress = () => {
  remote.button(g.dir);
  buzz(10);
};
const joyTick = () => {
  if (!g?.dir) return;
  joyPress();
  g.joyTimer = setTimeout(joyTick, joyInterval());
};
const placeKnob = (dx, dy) => {
  const max = dpad.clientWidth * 0.36;
  const d = Math.hypot(dx, dy);
  const k = d > max ? max / d : 1;
  knob.style.transform = `translate(-50%, -50%) translate(${dx * k}px, ${dy * k}px)`;
};
const endGesture = (e, tap) => {
  if (!g || (e && e.pointerId !== g.id)) return;
  const was = g;
  clearTimers();
  g = null;
  dpad.classList.remove('joy');
  lightArrow(null);
  lastPointerUp = Date.now();
  if (tap && !was.joy && !was.held && was.key) remote.button(was.key);
};
dpad.addEventListener('pointerdown', (e) => {
  if (g || (e.pointerType === 'mouse' && e.button !== 0)) return;
  const b = e.target.closest('[data-dir]');
  g = { id: e.pointerId, x: e.clientX, y: e.clientY, key: b?.dataset.dir || null, joy: false, held: false, dir: null, dist: 0 };
  try {
    dpad.setPointerCapture(e.pointerId);
  } catch {
    /* synthetic pointer */
  }
  if (g.key && g.key !== 'ENTER') {
    const key = g.key;
    g.hold = setTimeout(() => {
      g.held = true;
      remote.button(key);
      buzz(5);
      g.repeat = setInterval(() => remote.button(key), HOLD_EVERY);
    }, HOLD_DELAY);
  }
});
dpad.addEventListener('pointermove', (e) => {
  if (!g || e.pointerId !== g.id) return;
  const dx = e.clientX - g.x;
  const dy = e.clientY - g.y;
  g.dist = Math.hypot(dx, dy);
  if (!g.joy) {
    if (g.dist < JOY_START) return;
    clearTimers(); // a drag ends hold-to-repeat
    g.joy = true;
    // Knob starts where the finger went down, relative to the D-pad centre.
    const r = dpad.getBoundingClientRect();
    knob.style.left = `${g.x - r.left}px`;
    knob.style.top = `${g.y - r.top}px`;
    dpad.classList.add('joy');
  }
  placeKnob(dx, dy);
  if (g.dist < JOY_START) {
    // Back in the dead zone: pause until the finger leaves it again.
    if (g.dir) {
      clearTimeout(g.joyTimer);
      g.dir = null;
      lightArrow(null);
    }
    return;
  }
  const dir = joyDir(dx, dy, g.dir);
  if (dir !== g.dir) {
    clearTimeout(g.joyTimer);
    g.dir = dir;
    lightArrow(dir);
    joyPress();
    g.joyTimer = setTimeout(joyTick, joyInterval());
  }
});
dpad.addEventListener('pointerup', (e) => endGesture(e, true));
dpad.addEventListener('pointercancel', (e) => endGesture(e, false));
dpad.addEventListener('lostpointercapture', (e) => endGesture(e, false));
// Pointer taps are handled on pointerup (capture retargets the click); click stays for keyboard use.
dpad.addEventListener('click', (e) => {
  if (Date.now() - lastPointerUp < 600) return;
  const b = e.target.closest('[data-dir]');
  if (b) remote.button(b.dataset.dir);
});
dpad.addEventListener('contextmenu', (e) => e.preventDefault());

/* ---------- touchpad ---------- */
const pad = $('#pad');
attachTouchpad(pad, remote);
{
  const dot = $('.dot', pad);
  let start = null;
  const place = (e) => {
    const r = pad.getBoundingClientRect();
    dot.style.left = `${e.clientX - r.left}px`;
    dot.style.top = `${e.clientY - r.top}px`;
  };
  pad.addEventListener('pointerdown', (e) => {
    start = { x: e.clientX, y: e.clientY, t: Date.now(), moved: 0 };
    pad.classList.add('drag');
    place(e);
  });
  pad.addEventListener('pointermove', (e) => {
    if (!start) return;
    start.moved = Math.max(start.moved, Math.hypot(e.clientX - start.x, e.clientY - start.y));
    place(e);
  });
  const end = (e) => {
    pad.classList.remove('drag');
    if (start && e.type === 'pointerup' && start.moved < 8 && Date.now() - start.t < 300) {
      const r = pad.getBoundingClientRect();
      ripple(pad, e.clientX - r.left, e.clientY - r.top);
    }
    start = null;
  };
  pad.addEventListener('pointerup', end);
  pad.addEventListener('pointercancel', end);

  // Scroll strip: vertical drag = scroll wheel. Kept away from the touchpad's own handlers.
  const strip = $('#strip');
  let last = null;
  let acc = 0;
  let raf = 0;
  const flush = () => {
    raf = 0;
    const dy = Math.round(acc);
    acc -= dy;
    if (dy) remote.send({ type: 'scroll', dx: 0, dy }).catch(() => {});
  };
  const stop = (e) => e.stopPropagation();
  // A tap (no drag) on the top or bottom third = one notch, like one click of the Magic Remote wheel.
  const NOTCH = 60;
  let downY = 0;
  let moved = false;
  strip.addEventListener('pointerdown', (e) => {
    stop(e);
    try {
      strip.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    last = downY = e.clientY;
    moved = false;
    buzz(4);
  });
  strip.addEventListener('pointermove', (e) => {
    stop(e);
    if (last === null) return;
    if (!moved && Math.abs(e.clientY - downY) < 8) return;
    moved = true;
    acc += e.clientY - last;
    last = e.clientY;
    raf ||= requestAnimationFrame(flush);
  });
  for (const t of ['pointerup', 'pointercancel']) {
    strip.addEventListener(t, (e) => {
      stop(e);
      if (t === 'pointerup' && last !== null && !moved) {
        const r = strip.getBoundingClientRect();
        const f = (e.clientY - r.top) / r.height;
        const dir = f < 1 / 3 ? -1 : f > 2 / 3 ? 1 : 0;
        if (dir) {
          remote.send({ type: 'scroll', dx: 0, dy: dir * NOTCH }).catch(() => {});
          buzz();
        }
      }
      last = null;
    });
  }
}
function ripple(box, x, y) {
  const r = document.createElement('span');
  r.className = 'rip';
  r.style.left = `${x}px`;
  r.style.top = `${y}px`;
  box.appendChild(r);
  setTimeout(() => r.remove(), 520);
}

/* ---------- mini TV ---------- */
const mini = $('#mini');
const miniImg = $('#mini-img');
const miniMsg = $('#mini-msg');
let pictureBlack = false;
attachMiniTv(mini, remote);
mini.addEventListener('click', (e) => {
  const r = mini.getBoundingClientRect();
  ripple(mini, e.clientX - r.left, e.clientY - r.top);
});
const probe = document.createElement('canvas');
probe.width = probe.height = 12;
miniImg.addEventListener('load', () => {
  miniImg.hidden = false;
  try {
    const cx = probe.getContext('2d', { willReadFrequently: true });
    cx.drawImage(miniImg, 0, 0, 12, 12);
    const px = cx.getImageData(0, 0, 12, 12).data;
    let max = 0;
    for (let i = 0; i < px.length; i += 4) max = Math.max(max, px[i], px[i + 1], px[i + 2]);
    pictureBlack = max < 14;
  } catch {
    pictureBlack = false;
  }
  renderMini();
});
miniImg.addEventListener('error', () => {
  // a frame that can't be decoded shows as black, same as a DRM-blanked one
  miniImg.hidden = true;
  pictureBlack = true;
  renderMini();
});
function renderMini() {
  const cap = S.capture || {};
  const s = S.state;
  if (cap.url && miniImg.getAttribute('src') !== cap.url) miniImg.src = cap.url;
  const name = s.appTitle || remote.appTitle(s.appId) || 'This app';
  const drm = !!s.appId && !isHome(s.appId) && (DRM_APPS.test(s.appId) || DRM_APPS.test(s.appTitle || ''));
  let msg = '';
  if (gotHello && !S.features.miniTv) msg = "Mini TV isn't available: this add-on version has no screen capture. Update the app in Home Assistant.";
  else if (cap.supported === false)
    msg = `The TV refused to send its picture${cap.error ? ` (${cap.error})` : ''}, so Mini TV can't show it. Taps on this area still reach the TV.`;
  else if (drm) msg = `${name} blocks screenshots (DRM), so the picture stays black here. Taps on this area still reach the TV.`;
  else if (pictureBlack && cap.url) msg = 'The picture is black: this app probably blocks screenshots (DRM). Taps on this area still reach the TV.';
  else if (!cap.url) msg = 'Getting the picture from the TV…';
  miniMsg.textContent = msg;
  miniMsg.hidden = !msg;
  if (msg) miniImg.hidden = true;
  else if (cap.url && miniImg.complete && miniImg.naturalWidth) miniImg.hidden = false;
}

/* ---------- tabs ---------- */
let tab = ls.get('tab', 'buttons');
function setTab(next, { force = false } = {}) {
  // Mini TV is always a tab (0.3.0 hid it while the old mini_tv option was off, its default);
  // when the picture can't come, the tab itself says why.
  const miniOk = !!S.features.miniTv;
  $('#tabs').style.setProperty('--n', 3);
  if (!['buttons', 'touch', 'mini'].includes(next)) next = 'buttons';
  const prev = tab;
  tab = next;
  for (const b of document.querySelectorAll('#tabs button')) b.setAttribute('aria-pressed', String(b.dataset.arg === tab));
  $('#surf-buttons').hidden = tab !== 'buttons';
  $('#surf-touch').hidden = tab !== 'touch';
  $('#surf-mini').hidden = tab !== 'mini';
  fit();
  if (gotHello && miniOk && (prev !== tab || force)) {
    if (tab === 'mini') {
      remote.capture(true);
      renderMini();
    } else if (prev === 'mini') remote.capture(false);
  }
  return tab;
}
document.addEventListener('visibilitychange', () => {
  if (tab === 'mini' && S.features.miniTv && gotHello) remote.capture(!document.hidden);
});

/* ---------- sheets ---------- */
let opener = null;
function openSheet(name) {
  if (kbOpen) closeKeyboard();
  if (S.sheet !== name) opener = document.activeElement;
  S.sheet = name;
  $('#layer').hidden = false;
  for (const el of document.querySelectorAll('.sheet')) el.hidden = el.id !== `sheet-${name}`;
  if (name === 'more') renderMore();
  if (name === 'apps') renderAllApps();
  $(`#sheet-${name} [data-act="close"]`)?.focus({ preventScroll: true });
}
function closeSheet() {
  if (!S.sheet) return;
  S.sheet = null;
  $('#layer').hidden = true;
  for (const el of document.querySelectorAll('.sheet')) el.hidden = true;
  if (opener?.isConnected) opener.focus({ preventScroll: true });
  opener = null;
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (kbOpen) closeKeyboard();
  else if (S.sheet) closeSheet();
});

function renderAllApps() {
  const apps = [...S.apps].filter((a) => !isHome(a.id)).sort((a, b) => (a.title || '').localeCompare(b.title || ''));
  $('#apps-body').innerHTML = apps.length
    ? `<div class="kg apps-all">${apps
        .map((a) => `<button type="button" class="appb${a.id === S.state.appId ? ' cur' : ''}" data-act="app" data-arg="${esc(a.id)}">${art(a)}<span class="nm">${esc(a.title)}</span></button>`)
        .join('')}</div>`
    : '<p class="note">No apps yet: the TV sends its list once it is connected.</p>';
}

/* ---------- More sheet: every key, inputs, screen off, HA shortcuts, theme ---------- */
// key -> [label, icon or null (text badge), section]
const KEYS = {
  REWIND: ['Rewind', 'rew', 'play'],
  PLAY: ['Play', 'play', 'play'],
  PAUSE: ['Pause', 'pause', 'play'],
  STOP: ['Stop', 'stop', 'play'],
  FASTFORWARD: ['Forward', 'ff', 'play'],
  RECORD: ['Record', 'rec', 'play'],
  RECLIST: ['Rec. list', 'list', 'play'],
  CHANNELDOWN: ['CH −', 'minus', 'ch'],
  CHANNELUP: ['CH +', 'plus', 'ch'],
  GUIDE: ['Guide', 'guide', 'ch'],
  INFO: ['Info', 'info', 'ch'],
  LIST: ['List', 'list', 'ch'],
  PROGRAM: ['Program', null, 'ch'],
  RECENT: ['Recent', null, 'ch'],
  TV: ['Live TV', 'tv', 'ch'],
  MENU: ['Settings', 'gear', 'tv'],
  QMENU: ['Quick', 'sliders', 'tv'],
  INPUT_HUB: ['Inputs', 'input', 'tv'],
  SCREEN_REMOTE: ['•••', 'dots', 'tv'],
  MYAPPS: ['My apps', 'grid', 'tv'],
  SEARCH: ['Search', 'search', 'tv'],
  TIMER: ['Sleep', 'moon', 'tv'],
  EXIT: ['Exit', 'exit', 'tv'],
  CC: ['Subtitles', 'subs', 'watch'],
  SAP: ['Audio', 'audio', 'watch'],
  AD: ['Audio desc.', null, 'watch'],
  TELETEXT: ['Teletext', null, 'watch'],
  TEXTOPTION: ['Text opt.', null, 'watch'],
  ASPECT_RATIO: ['Ratio', null, 'watch'],
  EZPIC: ['Picture', 'pic', 'watch'],
  EYE_Q: ['Eye Q', null, 'watch'],
  LIVE_ZOOM: ['Zoom', 'zoom', 'watch'],
  MAGNIFIER_ZOOM: ['Magnifier', 'zoom', 'watch'],
  '3D_MODE': ['3D', null, 'watch'],
  NETFLIX: ['Netflix', null, 'apps'],
  AMAZON: ['Prime', null, 'apps'],
  DASH: ['–', null, 'num'],
  ASTERISK: ['*', null, 'num'],
};
const BADGE = { PROGRAM: 'PRG', RECENT: 'RCNT', AD: 'AD', TELETEXT: 'TXT', TEXTOPTION: 'T.OPT', ASPECT_RATIO: '16:9', EYE_Q: 'EYE', '3D_MODE': '3D', NETFLIX: 'N', AMAZON: 'PV' };
// On the main screen already, or deliberately left out (power is top right).
const SKIP = new Set(['UP', 'DOWN', 'LEFT', 'RIGHT', 'ENTER', 'BACK', 'HOME', 'VOLUMEUP', 'VOLUMEDOWN', 'MUTE', 'POWER']);
const SECTIONS = [
  ['play', 'Playback'],
  ['num', 'Numbers'],
  ['ch', 'Channels and guide'],
  ['colors', 'Colour keys'],
  ['tv', 'TV'],
  ['watch', 'While watching'],
  ['apps', 'App keys'],
  ['other', 'Other keys'],
];
const COLOURS = { RED: ['Red', '#c0392b'], GREEN: ['Green', '#2e8b57'], YELLOW: ['Yellow', '#e1b12c'], BLUE: ['Blue', '#2f5fa8'] };
const pretty = (k) => k.charAt(0) + k.slice(1).toLowerCase().replace(/_/g, ' ');
function keyButton(k) {
  if (/^[0-9]$/.test(k) || k === 'DASH' || k === 'ASTERISK') {
    const t = { DASH: ['–', 'Dash'], ASTERISK: ['*', 'Asterisk'] }[k] || [k, k];
    return `<button type="button" class="ct num" data-act="key" data-arg="${k}" aria-label="${t[1]}"><span class="circ">${t[0]}</span></button>`;
  }
  const [label, icon] = KEYS[k] || [pretty(k), null];
  const inner = icon ? ic(icon) : `<span class="txt">${esc(BADGE[k] || label)}</span>`;
  return `<button type="button" class="ct" data-act="key" data-arg="${esc(k)}" aria-label="${esc(label)}"><span class="circ">${inner}</span><span>${esc(label)}</span></button>`;
}
function renderMore() {
  const body = $('#more-body');
  const keep = body.scrollTop;
  const all = Object.values(S.buttons || {}).flat().filter((k) => !SKIP.has(k));
  const by = Object.fromEntries(SECTIONS.map(([id]) => [id, []]));
  for (const k of new Set(all)) {
    if (COLOURS[k]) by.colors.push(k);
    else if (/^[0-9]$/.test(k)) by.num.push(k);
    else by[KEYS[k]?.[2] || 'other'].push(k);
  }
  // number pad order: 1..9, 0, then dash / asterisk
  by.num.sort((a, b) => order(a) - order(b));
  const idx = (k) => (KEY_ORDER.indexOf(k) + 1 || 999);
  for (const id of ['play', 'ch', 'tv', 'watch', 'apps']) by[id].sort((a, b) => idx(a) - idx(b));
  const sec = (title, inner) => `<div class="sec"><h4>${title}</h4>${inner}</div>`;
  let h = '';
  for (const [id, title] of SECTIONS) {
    const keys = by[id];
    if (!keys.length && id !== 'tv') continue;
    if (id === 'colors') {
      h += sec(title, `<div class="cols">${keys.map((k) => `<button type="button" class="ckey${k === 'YELLOW' ? ' y' : ''}" style="background:${COLOURS[k][1]}" data-act="key" data-arg="${k}">${COLOURS[k][0]}</button>`).join('')}</div>`);
    } else if (id === 'tv') {
      const off = S.state.power === 'screen_off';
      const screen = `<button type="button" class="ct" data-act="screen" data-arg="${off ? 'screenOn' : 'screenOff'}"><span class="circ">${ic(off ? 'tv' : 'screenoff')}</span><span>${off ? 'Screen on' : 'Screen off'}</span></button>`;
      h += sec(title, `<div class="kg">${keys.map(keyButton).join('')}${screen}</div>`);
    } else h += sec(title, `<div class="kg">${keys.map(keyButton).join('')}</div>`);
  }
  if (S.inputs?.length) {
    h += sec(
      'Inputs',
      `<div class="list">${S.inputs
        .map((i) => {
          const cur = S.state.appId && i.appId === S.state.appId;
          return `<button type="button" class="wide${cur ? ' on' : ''}" data-act="input" data-arg="${esc(i.id)}"><span class="ic">${ic('input')}</span>${esc(i.label || i.id)}${i.connected === false ? '<small>Nothing connected</small>' : ''}</button>`;
        })
        .join('')}</div>`,
    );
  }
  if (S.shortcuts?.length) {
    h += sec(
      'Home Assistant',
      `<div class="list">${S.shortcuts
        .map((s) => `<button type="button" class="wide${s.state === 'on' ? ' on' : ''}" data-act="ha" data-arg="${esc(s.entity_id)}"><span class="ic">${ic('ha')}</span>${esc(s.name)}${s.state === 'on' || s.state === 'off' ? `<small>${s.state === 'on' ? 'On' : 'Off'}</small>` : ''}</button>`)
        .join('')}</div>`,
    );
  }
  {
    const s = S.state;
    const src = { option: 'set in the app options', wired: 'detected, cable', wifi: 'detected, Wi‑Fi', saved: 'detected earlier' }[s.macSource] || '';
    const rows = [
      ['Model', s.tv?.model ? `${s.tv.model}${s.tv.sw ? ` · webOS ${s.tv.sw}` : ''}` : null],
      ['Address', s.ip],
      ['MAC (power on)', s.mac ? `${s.mac}${src ? ` · ${src}` : ''}` : 'unknown: set tv_mac in the app options'],
    ].filter(([, v]) => v);
    h += sec(
      'This TV',
      `<dl class="info">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl><p class="note">Power on uses Wake-on-LAN. ${WAKE_HINT}</p>`,
    );
  }
  const pref = ls.get('theme', 'auto');
  const movie = !!S.features.movieModeTheme;
  const autoLabel = movie ? 'Auto (movie mode)' : 'Auto';
  const note = movie
    ? `Auto turns dark when Home Assistant movie mode is on (now ${S.ambient?.movieMode ? 'on' : 'off'}).`
    : "Auto follows this phone's light or dark setting.";
  h += sec(
    'Theme',
    `<div class="theme" role="group" aria-label="Theme">${[
      ['auto', autoLabel],
      ['light', 'Light'],
      ['dark', 'Dark'],
    ]
      .map(([v, l]) => `<button type="button" data-act="theme" data-arg="${v}" aria-pressed="${pref === v}">${l}</button>`)
      .join('')}</div><p class="note">${note}</p>`,
  );
  body.innerHTML = h;
  body.scrollTop = keep;
}
const KEY_ORDER = Object.keys(KEYS);
const order = (k) => ({ 0: 10, DASH: 11, ASTERISK: 12 })[k] ?? Number(k);

/* ---------- keyboard ----------
   A hidden input raises the phone keyboard; the text goes to the TV and shows in a small bar at
   the top. The layout never resizes: its height is fixed in --app-h (see fit()) and the viewport
   meta asks Chrome to overlay the keyboard. Back (button or gesture) while typing only closes the
   keyboard: we push a history entry while it is open, and also notice when Android's back hides
   the keyboard by itself (visual viewport grows back) or the input loses focus. */
const kbIn = $('#kb-in');
const kbo = $('#kbo');
const kboText = $('#kbo-text');
let kbOpen = false;
let kbHist = false;
let ignorePop = false;
let kbShown = false; // the soft keyboard was seen taking space (visual viewport shrank)
function drawKb() {
  const v = kbIn.value;
  kboText.textContent = kbIn.type === 'password' ? '•'.repeat(v.length) : v;
  kboText.classList.toggle('caret', kbOpen && document.activeElement === kbIn);
  const over = kboText.scrollWidth > kboText.clientWidth + 1;
  kboText.classList.toggle('ovf', over);
  kboText.scrollLeft = over ? kboText.scrollWidth : 0;
}
const kb = attachKeyboard(kbIn, remote, { onEnter: () => closeKeyboard(), onChange: drawKb });
function configureKeyboardInput() {
  const k = S.state.keyboard || {};
  kbIn.type = k.hidden ? 'password' : 'text';
  const ct = String(k.contentType || '').toLowerCase();
  kbIn.inputMode = /number|numeric|digit|pin|tel/.test(ct) ? 'numeric' : /url/.test(ct) ? 'url' : /mail/.test(ct) ? 'email' : 'text';
}
function openKeyboard({ auto = false } = {}) {
  if (S.sheet) closeSheet();
  configureKeyboardInput();
  $('#kbo-sub').textContent = auto ? 'TV text field · tap here to type' : 'Typing on the TV';
  if (!kbOpen) {
    kbOpen = true;
    kbShown = false;
    kbo.hidden = false;
    document.body.classList.add('typing');
    try {
      history.pushState({ kb: 1 }, '');
      kbHist = true;
    } catch {
      kbHist = false;
    }
    kb.open();
  } else kbIn.focus({ preventScroll: true });
  drawKb();
}
function closeKeyboard({ fromPop = false } = {}) {
  if (!kbOpen) return;
  kbOpen = false;
  kbShown = false;
  kbo.hidden = true;
  document.body.classList.remove('typing');
  kb.close();
  if (kbHist && !fromPop) {
    ignorePop = true;
    history.back();
  }
  kbHist = false;
  window.scrollTo(0, 0);
}
addEventListener('popstate', () => {
  if (ignorePop) {
    ignorePop = false;
    return;
  }
  if (kbOpen) closeKeyboard({ fromPop: true });
});
kbIn.addEventListener('focus', drawKb);
kbIn.addEventListener('blur', () => {
  drawKb();
  setTimeout(() => {
    if (kbOpen && document.activeElement !== kbIn) closeKeyboard();
  }, 250);
});
// Buttons in the bar must not steal focus from the input (that would drop the keyboard).
kbo.addEventListener('pointerdown', (e) => {
  if (e.target.closest('[data-act="kb-del"], [data-act="kb-focus"]')) e.preventDefault();
});
window.visualViewport?.addEventListener('resize', () => {
  if (!kbOpen) return;
  const vh = visualViewport.height;
  if (vh < appH - 120) kbShown = true;
  else if (kbShown && vh >= appH - 60) closeKeyboard(); // Android back hid the keyboard
});
let kbWasOpen = false;
function syncKeyboard() {
  const open = !!S.state.keyboard?.open;
  if (open && !kbWasOpen && remote.mode() === 'on') openKeyboard({ auto: true });
  else if (!open && kbWasOpen && kbOpen) closeKeyboard();
  else if (open && kbOpen) configureKeyboardInput();
  kbWasOpen = open;
}

/* ---------- size: fill the width, fit the height ---------- */
let appW = 0;
let appH = 0;
function measure(force = false) {
  const w = window.innerWidth;
  const h = window.innerHeight;
  // A keyboard that shrinks the window (browsers without overlays-content) must not reflow us.
  if (!force && (kbOpen || document.activeElement === kbIn) && w === appW && h < appH) return;
  if (!force && w === appW && h === appH) return;
  appW = w;
  appH = h;
  document.documentElement.style.setProperty('--app-h', `${h}px`);
  fit();
}
/**
 * Pick the control scale --s: as big as the width allows (base design is 358px of content), then
 * smaller until the D-pad surface is at least ~85% of the content width. Only if that fails even
 * at a modest scale, cap the shell width (side margins) so nothing scrolls or overlaps.
 */
function fit() {
  const root = document.documentElement.style;
  const main = $('#main');
  if (!appW) return;
  const surf = () => [...document.querySelectorAll('.surf')].find((el) => !el.hidden);
  const fits = (shellW) => {
    const el = surf();
    return !el || el.clientHeight >= 0.85 * (shellW - 32) - 1;
  };
  let shellW = appW;
  const prop = (w) => (w - 32) / 358;
  let s = Math.min(1.45, prop(shellW) * 1.12);
  const floor = () => Math.max(0.8, prop(shellW) * 0.9);
  root.setProperty('--shell-w', '100%');
  for (let i = 0; i < 60; i++) {
    root.setProperty('--s', s.toFixed(3));
    if (fits(shellW)) break;
    if (s > floor() + 0.001) s = Math.max(floor(), s - 0.03);
    else {
      shellW = Math.round(shellW * 0.97);
      if (shellW < 300) break;
      root.setProperty('--shell-w', `${shellW}px`);
      s = floor();
    }
  }
  document.body.dataset.scale = s.toFixed(3);
}
addEventListener('resize', () => measure());
addEventListener('orientationchange', () => setTimeout(() => measure(true), 300));

/* ---------- theme ---------- */
const darkMq = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const pref = ls.get('theme', 'auto');
  const dark = pref === 'auto' ? (S.features.movieModeTheme ? !!S.ambient?.movieMode : darkMq.matches) : pref === 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  $('meta[name="theme-color"]').content = dark ? '#171310' : '#efe6d8';
}
darkMq.addEventListener?.('change', applyTheme);

/* ---------- toast ---------- */
let toastTimer = 0;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

/* ---------- clicks ---------- */
document.addEventListener('pointerdown', (e) => {
  if (e.target.closest('button')) buzz();
});
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const { act, arg } = el.dataset;
  switch (act) {
    case 'key':
      remote.button(arg);
      break;
    case 'power-off':
      offTapped = Date.now();
      endWake();
      remote.power('off').finally(() => setTimeout(renderMode, 6100));
      renderMode();
      break;
    case 'power-on':
      powerOn();
      break;
    case 'movie':
      buzz();
      remote.send({ type: 'movie' }).catch((err) => toast(err.message));
      break;
    case 'recheck':
      // look for the TV right now; if the page itself has no connection to the add-on, start over
      buzz();
      el.classList.add('spin');
      setTimeout(() => el.classList.remove('spin'), 1200);
      if (gotHello && S.server !== 'down') remote.probe();
      else location.reload();
      break;
    case 'mute':
      buzz();
      if (gotHello && S.server !== 'down') remote.volume('mute');
      else fetch('api/command', { method: 'POST', body: JSON.stringify({ type: 'volume', action: 'mute' }) }).catch(() => {});
      el.classList.add('hit');
      setTimeout(() => el.classList.remove('hit'), 180);
      break;
    case 'sheet':
      openSheet(arg);
      break;
    case 'kbd':
      openKeyboard();
      break;
    case 'kb-focus':
      kbIn.focus({ preventScroll: true });
      break;
    case 'kb-close':
      closeKeyboard();
      break;
    case 'close':
      closeSheet();
      break;
    case 'tab':
      ls.set('tab', setTab(arg));
      break;
    case 'app':
      remote.launch(arg);
      if (S.sheet === 'apps') closeSheet();
      break;
    case 'pp':
      remote.playPause();
      break;
    case 'media':
      remote.media(arg);
      break;
    case 'track':
      remote.track(arg);
      break;
    case 'input':
      remote.input(arg);
      closeSheet();
      break;
    case 'screen':
      remote.power(arg);
      closeSheet();
      break;
    case 'ha':
      remote.ha(arg);
      break;
    case 'theme':
      ls.set('theme', arg);
      applyTheme();
      renderMore();
      break;
    case 'kb-del':
      kb.backspace();
      kbIn.focus({ preventScroll: true });
      break;
    default:
  }
});

/* ---------- store events ---------- */
remote.on((store, what) => {
  if (what && typeof what === 'object' && what.error) {
    toast(assumeOn() && remote.mode() !== 'on' ? 'The TV is still turning on. Try again in a moment.' : what.error);
    return;
  }
  switch (what) {
    case 'hello':
      gotHello = true;
      kbWasOpen = false;
      renderApps();
      renderVolumeControl();
      setTab(ls.get('tab', 'buttons'), { force: true });
      applyTheme();
      renderState();
      fit();
      if (S.sheet === 'more') renderMore();
      break;
    case 'state':
    case 'keyboard':
      renderState();
      if (S.sheet === 'more') renderMore();
      break;
    case 'apps':
      renderApps();
      renderNowPlaying();
      if (S.sheet === 'apps') renderAllApps();
      break;
    case 'inputs':
    case 'shortcuts':
      if (S.sheet === 'more') renderMore();
      break;
    case 'ambient':
      applyTheme();
      renderMovie();
      if (S.sheet === 'more') renderMore();
      break;
    case 'capture':
      if (tab === 'mini') renderMini();
      break;
    case 'server':
      if (store.server === 'down') gotHello = false;
      renderMode();
      break;
    default:
  }
});

/* ---------- decoration: a line-drawn branch behind the controls ---------- */
{
  const leaf = (l, w) => `M0 0Q${l * 0.45} ${-w} ${l} 0Q${l * 0.45} ${w} 0 0Z`;
  const n = 7;
  const L = 130;
  const pts = [];
  for (let i = 0; i <= n; i++) pts.push([(i / n) * L, Math.sin((i / n) * 1.7) * 14]);
  let s = `<path d="M${pts.map((p) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' L')}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>`;
  pts.forEach((p, i) => {
    if (!i) return;
    const k = 1 - i / (n + 2);
    const l = 32 * k + 8;
    s += `<g transform="translate(${p[0].toFixed(1)} ${p[1].toFixed(1)}) rotate(${i === n ? 8 : (i % 2 ? 1 : -1) * 52})"><path d="${leaf(l, l * 0.32)}" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M2 0H${(l * 0.8).toFixed(1)}" stroke="currentColor" stroke-width="1.1"/></g>`;
  });
  $('#deco').innerHTML = `<svg style="right:-14px;top:250px;width:110px;height:150px;opacity:.5" viewBox="-10 -70 140 140"><g transform="rotate(-100 60 0)">${s}</g></svg>`;
}

measure(true);
setTab(ls.get('tab', 'buttons'));
applyTheme();
renderMode();
remote.connect();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
