// Layout-independent client for the add-on's /ws protocol: connection, state, commands and the
// gesture helpers (touchpad, volume drag, mini-TV tap, keyboard diffing). The page only renders.

export function createRemote() {
  const listeners = new Set();
  const store = {
    server: 'connecting', // connecting | up | down
    state: {},
    apps: [],
    favorites: [],
    inputs: [],
    buttons: {},
    features: {},
    shortcuts: [],
    capture: null, // { url, seq, supported, error }
    ambient: { movieMode: null }, // from Home Assistant: movie mode on -> dark theme
  };
  let ws = null;
  let nid = 0;
  const waiting = new Map();
  let retry = 500;

  const emit = (what) => listeners.forEach((fn) => fn(store, what));

  function connect() {
    const base = location.pathname.replace(/[^/]*$/, '');
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${base}ws`);
    ws.onopen = () => {
      retry = 500;
      store.server = 'up';
      emit('server');
    };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      switch (m.type) {
        case 'hello':
          Object.assign(store, {
            state: m.state,
            apps: m.apps,
            favorites: m.favorites,
            inputs: m.inputs,
            buttons: m.buttons,
            features: m.features,
            ambient: m.ambient || { movieMode: null },
          });
          return emit('hello');
        case 'state':
          store.state = m.state;
          return emit('state');
        case 'apps':
          store.apps = m.apps;
          store.favorites = m.favorites;
          return emit('apps');
        case 'inputs':
          store.inputs = m.inputs;
          return emit('inputs');
        case 'keyboard':
          store.state = { ...store.state, keyboard: m.keyboard };
          return emit('keyboard');
        case 'ambient':
          store.ambient = { movieMode: m.movieMode };
          return emit('ambient');
        case 'shortcuts':
          store.shortcuts = m.shortcuts;
          return emit('shortcuts');
        case 'capture':
          store.capture = { ...(store.capture || {}), ...m };
          return emit('capture');
        case 'result': {
          const w = waiting.get(m.id);
          if (w) {
            waiting.delete(m.id);
            m.ok ? w.resolve(m.data) : w.reject(new Error(m.error));
          }
          if (!m.ok) emit({ error: m.error, command: m.command });
          return undefined;
        }
        default:
          return undefined;
      }
    };
    ws.onclose = () => {
      store.server = 'down';
      emit('server');
      for (const [, w] of waiting) w.reject(new Error('disconnected'));
      waiting.clear();
      setTimeout(connect, retry);
      retry = Math.min(retry * 2, 5000);
    };
  }

  /** Fire-and-forget command; returns a promise for callers that care. */
  function send(cmd) {
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error('not connected'));
    const id = ++nid;
    ws.send(JSON.stringify({ ...cmd, id }));
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      setTimeout(() => waiting.delete(id) && reject(new Error('timeout')), 10000);
    }).catch((err) => {
      console.warn(cmd.type, err.message);
      throw err;
    });
  }
  const quiet = (cmd) => send(cmd).catch(() => {});

  const api = {
    store,
    connect,
    send,
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    button: (name) => quiet({ type: 'button', name }),
    launch: (appId) => quiet({ type: 'launch', appId }),
    input: (inputId) => quiet({ type: 'input', inputId }),
    volume: (action, value) => quiet({ type: 'volume', action, value }),
    playPause: () => quiet({ type: 'playPause' }),
    media: (action) => quiet({ type: 'media', action }),
    track: (dir) => quiet({ type: 'track', dir }),
    power: (action) => quiet({ type: 'power', action }),
    search: (appId) => quiet({ type: 'search', appId }),
    ha: (entityId) => quiet({ type: 'ha', entityId }),
    capture: (on) => quiet({ type: 'capture', on }),
    tap: (x, y) => quiet({ type: 'tap', x, y }),
    text: (action, extra = {}) => quiet({ type: 'text', action, ...extra }),

    /** What the UI should show as a whole: off screen, pairing note or the remote. */
    mode() {
      const s = store.state;
      if (store.server !== 'up') return 'server-down';
      if (s.connection === 'pairing') return 'pairing';
      if (s.connection !== 'connected' || s.power === 'off') return 'off';
      return 'on';
    },

    appTitle(id) {
      return store.apps.find((a) => a.id === id)?.title || store.state.appTitle || id;
    },

    /** Favourites first (in configured order), then the rest. */
    orderedApps() {
      const fav = store.favorites.map((id) => store.apps.find((a) => a.id === id)).filter(Boolean);
      return { favorites: fav, rest: store.apps.filter((a) => !store.favorites.includes(a.id)) };
    },
  };
  return api;
}

/** Haptic tick where supported (Android Chrome); iOS Safari ignores it. */
export const buzz = (ms = 8) => navigator.vibrate?.(ms);

/**
 * Touchpad on an element: one finger drag moves the pointer (with acceleration), a short tap
 * clicks, two-finger drag scrolls. Moves are batched per animation frame.
 */
export function attachTouchpad(el, remote, { speed = 1.6, accel = 0.06 } = {}) {
  const pts = new Map();
  let acc = { dx: 0, dy: 0, sx: 0, sy: 0 };
  let start = null;
  let moved = 0;
  let raf = 0;
  const flush = () => {
    raf = 0;
    if (acc.dx || acc.dy) remote.send({ type: 'move', dx: acc.dx, dy: acc.dy }).catch(() => {});
    if (acc.sx || acc.sy) remote.send({ type: 'scroll', dx: Math.round(acc.sx), dy: Math.round(acc.sy) }).catch(() => {});
    acc = { dx: 0, dy: 0, sx: 0, sy: 0 };
  };
  const queue = () => raf || (raf = requestAnimationFrame(flush));
  el.style.touchAction = 'none';
  el.addEventListener('pointerdown', (e) => {
    el.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 1) {
      start = Date.now();
      moved = 0;
    }
  });
  el.addEventListener('pointermove', (e) => {
    const p = pts.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    moved += Math.abs(dx) + Math.abs(dy);
    if (pts.size >= 2) {
      acc.sx += dx / 2;
      acc.sy += dy / 2;
    } else {
      const f = speed * (1 + accel * Math.hypot(dx, dy));
      acc.dx += dx * f;
      acc.dy += dy * f;
    }
    queue();
  });
  const end = (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (pts.size === 0 && moved < 8 && Date.now() - start < 300) {
      buzz();
      remote.send({ type: 'click' }).catch(() => {});
    }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

/**
 * Volume slider: dragging changes volume RELATIVE to where the drag starts (a stray tap never
 * jumps it), sends at most ~12 updates/s, and shows the local value immediately.
 * `axis` 'x' or 'y'. `render(value)` updates the slider's look. A drag only starts after
 * `slop` px; a press that never moves that far is a tap: `onTap(fraction)` gets where along the
 * slider it landed (0 = start/left/bottom, 1 = end), e.g. to step the volume from the end icons.
 */
export function attachVolume(el, remote, { axis = 'x', max = 100, range = 50, slop = 6, render, onTap } = {}) {
  let startPos = 0;
  let startVal = 0;
  let local = null;
  let down = false;
  let timer = 0;
  let pending = null;
  const flush = () => {
    timer = 0;
    if (pending !== null) remote.volume('set', pending);
    pending = null;
  };
  el.style.touchAction = 'none';
  el.addEventListener('pointerdown', (e) => {
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic events */
    }
    down = true;
    startPos = axis === 'x' ? e.clientX : e.clientY;
    startVal = remote.store.state.volume ?? 0;
    local = null;
  });
  el.addEventListener('pointermove', (e) => {
    if (!down) return;
    const px = axis === 'x' ? e.clientX - startPos : startPos - e.clientY;
    if (local === null && Math.abs(px) < slop) return;
    if (local === null) local = startVal;
    const size = axis === 'x' ? el.clientWidth : el.clientHeight;
    const v = Math.max(0, Math.min(max, Math.round(startVal + (px / size) * range)));
    if (v !== local) {
      local = v;
      buzz(3);
      render?.(v);
      pending = v;
      if (!timer) timer = setTimeout(flush, 80);
    }
  });
  const end = (e) => {
    if (!down) return;
    down = false;
    const wasDrag = local !== null;
    local = null;
    clearTimeout(timer);
    flush();
    if (!wasDrag && e.type === 'pointerup' && onTap) {
      const r = el.getBoundingClientRect();
      onTap(axis === 'x' ? (e.clientX - r.left) / r.width : (r.bottom - e.clientY) / r.height);
    }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  return { dragging: () => local !== null };
}

/**
 * Keyboard bridge: a hidden <input> whose edits are diffed into insertText/deleteCharacters.
 * Call `open()` when the TV raises its keyboard (must happen in/near a user gesture on iOS).
 * `onEnter` runs after Enter was sent (keyboard Enter key or `enter()`).
 */
export function attachKeyboard(input, remote, { onEnter, onChange } = {}) {
  let last = '';
  const sync = () => {
    const v = input.value;
    let common = 0;
    while (common < last.length && common < v.length && last[common] === v[common]) common++;
    const removed = last.length - common;
    const added = v.slice(common);
    if (removed) remote.text('delete', { count: removed });
    if (added) remote.text('insert', { text: added });
    last = v;
    onChange?.(v);
  };
  const enter = () => {
    remote.text('enter');
    input.value = last = '';
    onChange?.('');
    onEnter?.();
  };
  input.addEventListener('input', sync);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      enter();
    } else if (e.key === 'Backspace' && !input.value) {
      remote.text('delete', { count: 1 });
    }
  });
  return {
    open() {
      input.value = last = '';
      onChange?.('');
      input.focus({ preventScroll: true });
    },
    close() {
      input.blur();
    },
    enter,
    /** One character back: from the local text when there is any, else straight to the TV. */
    backspace() {
      if (input.value) {
        input.value = input.value.slice(0, -1);
        sync();
      } else remote.text('delete', { count: 1 });
    },
    /** Empty the field here and on the TV (what this phone typed). */
    clear() {
      input.value = '';
      sync();
    },
  };
}

/** Mini TV: tap on the image -> normalized coordinates for the pointer mapping. */
export function attachMiniTv(img, remote) {
  img.addEventListener('click', (e) => {
    const r = img.getBoundingClientRect();
    buzz();
    remote.tap((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
  });
}

/** Swipe on the D-pad ring = arrow key (for eyes-free use); tap areas still work as buttons. */
export function attachSwipe(el, onDir, { min = 28 } = {}) {
  let s = null;
  el.addEventListener('pointerdown', (e) => (s = { x: e.clientX, y: e.clientY }));
  el.addEventListener('pointerup', (e) => {
    if (!s) return;
    const dx = e.clientX - s.x;
    const dy = e.clientY - s.y;
    s = null;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < min) return;
    onDir(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'RIGHT' : 'LEFT') : dy > 0 ? 'DOWN' : 'UP');
  });
}

/** Apps that block screenshots (mini TV shows black). */
export const DRM_APPS = /netflix|disney|amazon|prime|hbo|max|videoland|viaplay|skyshowtime|apple/i;
