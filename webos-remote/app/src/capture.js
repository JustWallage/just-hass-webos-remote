import { EventEmitter } from 'node:events';
import { log as defaultLog } from './log.js';
import { tvGet } from './http-get.js';

/**
 * Experimental mini live TV: polls ssap://tv/executeOneShot (~1 fps) while at least one viewer
 * wants frames, downloads the JPEG the TV points to and keeps the latest frame in memory.
 * DRM apps (Netflix, Disney+, ...) come back black; some firmware refuses capture entirely,
 * in which case `supported` turns false and the UI should say so.
 */
export class Capture extends EventEmitter {
  constructor(tv, { intervalMs = 1000, get = tvGet, log = defaultLog } = {}) {
    super();
    this.tv = tv;
    this.intervalMs = intervalMs;
    this.get = get;
    this.log = log;
    this.viewers = new Set();
    this.frame = null; // { buf, type, seq, at }
    this.seq = 0;
    this.supported = null; // null = unknown, true/false after the first attempt
    this.error = null;
    this.timer = null;
    this.busy = false;
  }

  watch(id) {
    this.viewers.add(id);
    if (!this.timer) this.schedule(0);
  }

  unwatch(id) {
    this.viewers.delete(id);
    if (!this.viewers.size) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  schedule(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), ms);
  }

  async tick() {
    if (!this.viewers.size) {
      this.timer = null;
      return;
    }
    const started = Date.now();
    if (!this.busy && this.tv.connected) {
      this.busy = true;
      try {
        await this.grab();
      } finally {
        this.busy = false;
      }
    }
    if (!this.viewers.size) {
      this.timer = null;
      return;
    }
    if (this.supported === false) {
      // keep viewers informed but stop hammering the TV
      this.schedule(30000);
      return;
    }
    this.schedule(Math.max(100, this.intervalMs - (Date.now() - started)));
  }

  async grab() {
    try {
      const res = await this.tv.screenshot();
      const uri = res.imageUri || res.uri;
      if (!uri) throw new Error('TV returned no imageUri');
      const { buf, type } = await this.get(uri);
      this.frame = { buf, type: type.startsWith('image/') ? type : 'image/jpeg', seq: ++this.seq, at: Date.now() };
      this.supported = true;
      this.error = null;
      this.emit('frame', { seq: this.seq, at: this.frame.at });
    } catch (err) {
      this.error = err.message;
      if (this.supported !== true) this.supported = false;
      this.log.debug(`capture failed: ${err.message}`);
      this.emit('error-state', { supported: this.supported, error: this.error });
    }
  }
}
