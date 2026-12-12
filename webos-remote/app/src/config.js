import fs from 'node:fs';

const OLD_DEFAULT_FAVORITES = ['netflix', 'youtube.leanback.v4', 'Videoland', 'NPO Start'];

export const DEFAULTS = {
  tv_host: '',
  tv_mac: '',
  port: 8765,
  // http://remote.local: mDNS name ('' = off) and the app on port 80 as well (no :8765 needed).
  mdns_name: 'remote',
  listen_port_80: true,
  wol_broadcast: '255.255.255.255',
  favorites: ['netflix', 'youtube.leanback.v4', 'Spotify', 'Videoland', 'NPO Start'],
  // The phone's Home key opens this app (our own launcher); '' = the TV's stock home.
  home_app: 'nl.just.home',
  mini_tv_interval_ms: 1000,
  pointer_scale: 1,
  track_skip: 'channel',
  // 'buttons' = - and + (volume goes to the Sharp, the TV's own number means nothing); 'slider' = the old TV slider.
  volume_control: 'buttons',
  // POSTed when the TV refuses mute (sound out over optical), e.g. http://192.168.2.15/button/Mute/press.
  mute_fallback_url: '',
  // Volume level of the speakers behind optical out, from the IR board's estimate (ESPHome number),
  // e.g. http://192.168.2.15/number/Volume; used while the TV's sound output is speaker_volume_output.
  speaker_volume_url: '',
  speaker_volume_output: 'external_optical',
  // Home Assistant entity behind the Movie button and the remote's yellow key ('' = theme_entity).
  movie_mode_entity: '',
  screen_width: 1920,
  screen_height: 1080,
  ha_shortcuts: [],
  theme_entity: 'input_boolean.movie_mode',
  ha_url: '',
  ha_token: '',
  log_level: 'info',
};

/** Options come from /data/options.json (written by the Supervisor) with env overrides for dev. */
export function loadConfig({ optionsPath = process.env.OPTIONS_PATH || '/data/options.json', env = process.env } = {}) {
  let opts = {};
  try {
    opts = JSON.parse(fs.readFileSync(optionsPath, 'utf8'));
  } catch {
    opts = {};
  }
  const cfg = { ...DEFAULTS, ...opts };
  // Installs keep the favourites saved at install time: move the untouched old default to the new one.
  if (JSON.stringify(cfg.favorites) === JSON.stringify(OLD_DEFAULT_FAVORITES)) cfg.favorites = [...DEFAULTS.favorites];
  if (env.TV_HOST) cfg.tv_host = env.TV_HOST;
  if (env.TV_MAC) cfg.tv_mac = env.TV_MAC;
  if (env.PORT) cfg.port = Number(env.PORT);
  cfg.data_dir = env.DATA_DIR || '/data';
  // The base image starts us through s6-overlay's /init, which keeps the container environment
  // (SUPERVISOR_TOKEN included) in files instead of passing it on.
  cfg.supervisor_token = env.SUPERVISOR_TOKEN || readEnvFile('/run/s6/container_environment/SUPERVISOR_TOKEN');
  return cfg;
}

function readEnvFile(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}
