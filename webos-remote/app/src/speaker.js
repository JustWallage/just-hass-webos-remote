import { EventEmitter } from 'node:events';

// Volume of external speakers that can't report it themselves (e.g. the Sharp behind optical out),
// read from something that estimates it: the IR board counts every volume step it sends and serves
// it as an ESPHome number (GET /number/<name> -> { value, max_value, ... }).
// Used only while the TV's sound output is `output`; otherwise the TV's own volume counts.

const toNum = (v) => (v === undefined || v === null || v === '' ? null : Number(v));

export class SpeakerVolume extends EventEmitter {
  constructor({ url = '', output = 'external_optical', tv, log, fetchImpl = globalThis.fetch, pollMs = 2000 } = {}) {
    super();
    this.url = url;
    this.output = output;
    this.tv = tv;
    this.log = log;
    this.fetch = fetchImpl;
    this.pollMs = pollMs;
    this.value = null;
    this.max = null;
    this.holdUntil = 0; // after our own steps, the board's count lags its IR queue: keep our value
    this.timer = null;
    this.soon = null;
  }

  get enabled() {
    return !!this.url;
  }

  /** True when the TV plays through these speakers and we know their level. */
  active() {
    return this.enabled && this.tv.state.soundOutput === this.output && this.value !== null;
  }

  /** Poll while `wanted()` (e.g. a phone is connected) and the TV uses these speakers. */
  start(wanted = () => true) {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => {
      if (wanted() && this.tv.state.soundOutput === this.output) this.refresh();
    }, this.pollMs);
    this.timer.unref?.();
    this.refresh();
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.soon);
    this.timer = null;
  }

  async refresh() {
    if (!this.enabled) return;
    try {
      const r = await this.fetch(this.url, { signal: AbortSignal.timeout(2500) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const value = toNum(j.value ?? j.state);
      const max = toNum(j.max_value ?? j.max);
      if (value === null || Number.isNaN(value)) throw new Error('no value in the answer');
      if (max !== null && !Number.isNaN(max)) this.max = max;
      if (Date.now() < this.holdUntil) return;
      this.set(Math.round(value));
    } catch (err) {
      this.log?.debug?.(`speaker volume ${this.url}: ${err.message}`);
    }
  }

  /**
   * Our own value (after sending steps); keeps it for a while so a lagging read doesn't jump back.
   * The board sends queued steps with a gap of its own (its "Volume step gap", up to ~1 s), so the
   * hold covers every step still in its queue and is never shortened by a later step.
   */
  local(value, { pendingSteps = 1 } = {}) {
    this.holdUntil = Math.max(this.holdUntil, Date.now() + 1200 + pendingSteps * 1000);
    this.set(value);
    clearTimeout(this.soon);
    this.soon = setTimeout(() => this.refresh(), this.holdUntil - Date.now() + 50);
    this.soon.unref?.();
  }

  set(value) {
    const max = this.max ?? Infinity;
    const v = Math.max(0, Math.min(max, value));
    if (v === this.value) return;
    this.value = v;
    this.emit('change', v);
  }
}
