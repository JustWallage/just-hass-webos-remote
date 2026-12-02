import { log as defaultLog } from './log.js';

/**
 * Optional Home Assistant hooks: run scenes/scripts/toggles listed in the add-on options.
 * Uses the Supervisor proxy (homeassistant_api: true, no token to manage) or ha_url + ha_token.
 */
export class HomeAssistant {
  constructor({ shortcuts = [], supervisorToken = '', url = '', token = '', fetchImpl = fetch, log = defaultLog }) {
    this.shortcuts = (shortcuts || []).filter((s) => s && typeof s.entity_id === 'string' && s.entity_id.includes('.'));
    if (url && token) {
      this.base = url.replace(/\/+$/, '') + '/api';
      this.token = token;
    } else if (supervisorToken) {
      this.base = 'http://supervisor/core/api';
      this.token = supervisorToken;
    } else {
      this.base = null;
    }
    this.fetch = fetchImpl;
    this.log = log;
  }

  /** True when an HA API is reachable at all (Supervisor or url+token), shortcuts or not. */
  get available() {
    return !!this.base;
  }

  async state(entityId) {
    if (!this.base) return null;
    const res = await this.call(`/states/${encodeURIComponent(entityId)}`);
    return res?.state ?? null;
  }

  get enabled() {
    return !!this.base && this.shortcuts.length > 0;
  }

  async call(path, init = {}) {
    const res = await this.fetch(this.base + path, {
      ...init,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', ...(init.headers || {}) },
    });
    if (!res.ok) throw new Error(`Home Assistant ${path}: HTTP ${res.status}`);
    return res.json();
  }

  /** Shortcuts with their current state (on/off for toggles), for the UI. */
  async list() {
    if (!this.enabled) return [];
    return Promise.all(
      this.shortcuts.map(async (s) => {
        let state = null;
        try {
          state = (await this.call(`/states/${encodeURIComponent(s.entity_id)}`)).state;
        } catch (err) {
          this.log.debug(err.message);
        }
        return { name: s.name || s.entity_id, entity_id: s.entity_id, icon: s.icon || null, state };
      }),
    );
  }

  /** scene/script -> turn_on, everything else -> toggle. Only entities listed in the options. */
  async run(entityId) {
    if (!this.base) throw new Error('Home Assistant hooks not configured');
    if (!this.shortcuts.some((s) => s.entity_id === entityId)) throw new Error(`not a configured shortcut: ${entityId}`);
    const domain = entityId.split('.')[0];
    const service = domain === 'scene' || domain === 'script' ? 'turn_on' : 'toggle';
    const target = ['scene', 'script', 'input_boolean', 'light', 'switch', 'fan', 'media_player'].includes(domain) ? domain : 'homeassistant';
    await this.call(`/services/${target}/${service}`, { method: 'POST', body: JSON.stringify({ entity_id: entityId }) });
    return { domain: target, service };
  }
}
