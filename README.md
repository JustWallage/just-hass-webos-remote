# webOS Phone Remote (Home Assistant add-on)

A Home Assistant add-on that serves a phone web app (installable PWA) to replace the LG Magic Remote.
It talks to the TV directly over LG's local websocket API (SSAP), so it needs no cloud and no LG
account. Built for an LG OLED48CX6LB (webOS 5) and a Raspberry Pi 4 running HA OS. It should work
on any webOS TV from 2018 onwards.

> **Status:** backend and phone UI done, tested against a mock TV. Nothing has been tried on the
> real TV yet. See [What's verified](#whats-verified-and-whats-not).

## The app

One screen, made for the thumb. At the top are Power, then Home / Keyboard / Mute / More, your
favourite apps (with *All apps* first), and the Buttons / Touchpad / Mini TV tabs. Below those is the big
D-pad (or the touchpad, or the mini TV). Tap the D-pad's arrows and OK, or hold a finger on it and drag
it like a joystick to keep pressing arrows. Under that are Back plus the volume slider, and at the very
bottom is the now-playing card with play/pause (full width). *More* has every other Magic Remote key,
the inputs, screen off, the Home Assistant shortcuts and the theme. The theme turns dark automatically
when Home Assistant's movie mode is on. When the TV is off, the whole screen is one power button.

## Features

| Feature | How | Status |
|---|---|---|
| Pairing | SSAP `register` with a one-time prompt on the TV. The client key is kept in `/data/state.json`. Tries `wss://:3001` (self-signed) first, then falls back to `ws://:3000` and remembers which one worked. | tested (mock) |
| Every Magic Remote key | Pointer input socket (`type:button`): arrows/OK/back/home/exit, volume, channel, 0-9, colour keys, play/pause/stop/rew/ff/record, settings (`MENU`), quick settings (`QMENU`), info, guide, list, recent, `SCREEN_REMOTE` (the "…" key), search, subtitles/audio/teletext, zoom, aspect, power. Full list: `GET /api/buttons`. | tested (mock) |
| D-pad joystick | Tap = one key; hold an arrow still = repeat. Hold anywhere on the D-pad and drag past 24px: the dominant axis picks the arrow, one press goes out at once, then it repeats while held (every 350ms just past the threshold, down to 100ms at full deflection). Changing direction switches, back to the middle pauses, release stops; a drag never sends OK. A knob follows the finger, the active arrow lights up, 10ms vibration per press where the phone supports it. | tested (Playwright mouse + touch) |
| Touchpad | Relative pointer `move` (also drag), `click` and `scroll` | tested (mock) |
| Keyboard | Subscribes to `com.webos.service.ime/registerRemoteKeyboard`. When the TV focuses a text field, the UI gets `keyboard.open` and raises the phone keyboard. A hidden input takes the typing (only the phone keyboard shows) and a small bar at the top shows the text; the layout height is fixed (`interactive-widget=overlays-content` + a height measured without the keyboard), so opening/closing never resizes it. Back while typing only closes the keyboard. Typing uses `insertText` / `deleteCharacters` / `sendEnterKey`. | tested (mock + Chromium); Android keyboard needs a real-phone test |
| Live status | Pushed over the websocket: connection (connecting/pairing/connected), power (on/screen_off/off), foreground app and its name, volume/mute/sound output, play state, live TV channel and programme | tested (mock) |
| Play state | `com.webos.media/getForegroundAppInfo` (playing/paused). Apps that never report it (Spotify) get the state of our own last play/pause (`playStateAssumed: true`), so play/pause is a real toggle and shows the pause icon while playing. Unknown counts as playing: the first tap pauses. | toggle tested (mock); what the CX reports per app needs a real test |
| Next / previous track | No SSAP call or key name for track skip exists (`media.controls` has only play/pause/stop/rewind/fastForward, which seek). Option `track_skip: channel` (default) sends `CHANNELUP` / `CHANNELDOWN`, which TV music apps commonly map to next/previous; `track_skip: seek` is the old rewind/fast-forward. | guess, check on the CX |
| Now-playing title | No SSAP API gives app titles (Netflix, YouTube, …). The UI shows the app name. Live TV shows the programme name. | by design |
| Apps | `listLaunchPoints` (live updates) with icons proxied from the TV (`/api/icon/<appId>`). Launch via `system.launcher/launch`. | tested (mock) |
| Inputs | `tv/getExternalInputList` and `tv/switchInput` | tested (mock) |
| Power on | Wake-on-LAN to the MAC of the interface the TV is connected on (or `tv_mac`), plus its other MAC, sent to `wol_broadcast`, every LAN subnet broadcast of the host and the TV's IP, ports 9 and 7, 5 rounds over ~1.5 s. The phone shows *Turning on…*, then the remote after 3 s with a status chip (*Turning on…* → *TV on*, or *TV not answering* after 25 s; back to the off screen after 2 min without an answer); the add-on reconnects fast for a minute. Turns the screen back on if it was only screen-off. | tested (UDP + mock); needs the TV setting below |
| Power off | `system/turnOff`. Screen-off/on is also available. | tested (mock) |
| Search per app | See [below](#search-per-app) | experimental |
| Mini live TV | `ssap://tv/executeOneShot` returns a 960×540 JPEG. The add-on polls it about once a second while someone is watching. Tapping the image maps to the pointer: park it in the top-left corner, walk to the spot in small steps, then click. | experimental; always a tab (runs only while the tab is open) |
| HA shortcuts | Scenes/scripts/toggles listed in the options, e.g. `input_boolean.movie_mode`. Goes through the Supervisor API, so no token is needed. | tested (fake HA) |

## Install (HA OS)

1. In Home Assistant go to **Settings → Add-ons → Add-on store → ⋮ → Repositories** and add
   `https://github.com/JustWallage/just-hass-webos-remote`.
   Until the PR is merged, use the branch: `https://github.com/JustWallage/just-hass-webos-remote#claude/v1`.
2. Install **webOS Phone Remote**. The Pi builds the image, which takes a few minutes. Start it.
3. Options: set `tv_host` to the TV's IP. Leave it empty to auto-discover via SSDP, which only works while the TV is on.
   Give the TV a fixed IP in the router.
4. **Pairing (at home, TV on):** open the add-on log. The TV shows *"Allow this device to connect?"*. Accept it with the
   Magic Remote. You only do this once. The key survives restarts and updates, but not uninstalling.
5. On the phone, open `http://remote.local` (or `http://homeassistant.local:8765`, or `http://<pi-ip>:8765`) and add it to the home screen.

### TV settings for power-on

- *Settings → All settings → General → Devices → TV Management / Mobile TV On → **Turn on via Wi-Fi***
  (on the CX: *Connection → Mobile Connection Management → TV On With Mobile*). This is needed **even over ethernet**.
- *Quick Start+* on. Reports conflict on whether it's needed over ethernet. Turn it on if WoL doesn't wake the TV.
- The MAC address is read from the TV on first connect (the wired or Wi-Fi one, whichever the TV
  uses) and stored. The add-on log prints it (`TV MAC for Wake-on-LAN: ...`), and the phone shows it
  under *More → This TV*. `tv_mac` overrides it: find it on the TV under *Settings → All settings →
  General → About This TV* (or *Network → Wired/Wi-Fi connection → Advanced*), or in your router.
- Each power-on is logged at info level: the MACs, every address it sent to and any send errors.

## Options

| Option | Default | |
|---|---|---|
| `tv_host` | empty → SSDP discovery | TV IP/hostname |
| `tv_mac` | read from TV | MAC for Wake-on-LAN (`aa:bb:cc:dd:ee:ff`); only needed when the TV was never on while the add-on ran, or detection picks the wrong one |
| `port` | 8765 | port the phone app is served on (host network) |
| `mdns_name` | remote | the add-on answers `<name>.local` on the LAN (mDNS) with the Pi's address; empty = off |
| `listen_port_80` | true | also serve the app on port 80, so `http://remote.local` needs no `:8765` (a warning in the log if port 80 is taken) |
| `wol_broadcast` | 255.255.255.255 | extra broadcast address; the subnet broadcasts of the host's interfaces are always added |
| `favorites` | Netflix, YouTube, Spotify, Videoland, NPO Start | app ids **or app titles** (Videoland's and NPO Start's ids aren't published) for the launcher row (up to five; apps not on the TV are skipped); everything else is under *All apps* |
| `home_app` | `nl.just.home` | app the phone's **Home** button opens (our own launcher); empty = the TV's stock home. If the app isn't on the TV or won't start, Home falls back to the stock Home key |
| `mini_tv_interval_ms` | 1000 | screenshot interval |
| `track_skip` | channel | next/previous track: `channel` = CHANNELUP/CHANNELDOWN, `seek` = rewind/fast-forward |
| `volume_control` | buttons | `buttons` = − and + (tap = one step, hold = repeat); `slider` = the old drag slider with the TV's volume number. Both send volume to the TV, so they follow whatever the TV outputs to (with optical out the TV refuses the step but its volume daemon passes it to the Sharp). |
| `mute_fallback_url` | (empty) | POSTed when the TV refuses mute (sound out over optical, where the TV reports nothing about it), e.g. the Sharp IR board's `http://192.168.2.15/button/Mute/press`; empty = just report the refusal |
| `speaker_volume_url` | (empty) | Volume level of speakers that can't report it, used while the TV's sound output is `speaker_volume_output`: an ESPHome number with `value` and `max_value`, e.g. the Sharp IR board's `http://192.168.2.15/number/Volume?detail=all` (ESPHome only sends `max_value` with `detail=all`). The slider then shows that level on the speakers' own scale, and dragging it sends single volume steps through the TV, about 15 a second |
| `speaker_volume_output` | `external_optical` | The TV sound output those speakers are on |
| `movie_mode_entity` | (empty = `theme_entity`) | Home Assistant entity the **Movie** button in the top row toggles (also `POST /api/command {"type":"movie"}`, e.g. from a remote key) |
| `pointer_scale` | 1 | tap-to-click calibration for the mini TV (pointer acceleration differs per firmware) |
| `ha_shortcuts` | [] | list of `{name, entity_id, icon?}`. `scene.*`/`script.*` are turned on, everything else is toggled. |
| `theme_entity` | `input_boolean.movie_mode` | when this entity is `on`, the app switches to its dark theme (Theme: Auto) |
| `ha_url` / `ha_token` | empty | only if you don't want the Supervisor API (e.g. running outside HA) |
| `log_level` | info | |

Example shortcut:

```yaml
ha_shortcuts:
  - name: Movie mode
    entity_id: input_boolean.movie_mode
```

## Search per app

**Not in the phone app since 0.4.0**: the Search button did nothing on the CX in YouTube and Netflix
over two rounds, so it was removed and the now-playing card takes its place. Use the app's own
search with the D-pad; the phone keyboard still pops up by itself when a text field gets focus. The
`search` command below stays in the API for experiments.

The `search` command runs a per-app route. When the app's search field gets focus, the TV fires the
keyboard event and the phone keyboard pops up by itself, so you just type.

| App | Route | Status |
|---|---|---|
| YouTube (`youtube.leanback.v4`) | Launch (or relaunch) with `params.contentTarget = 'https://www.youtube.com/tv#/search'` (`?q=<query>` with a query). The app loads a contentTarget starting with the YouTube origin as its URL (as webosbrew/youtube-webos mirrors); `#/search` is the leanback search page. 0.2's `#/?launch=search&va=search` did nothing on the CX. | experimental: check on the CX |
| Netflix (`netflix`) | No public search deep link. Key macro: launch + wait when closed; when already open first one `BACK` (leaves the player; 0.2 pressed LEFT/UP/ENTER inside the player, which opened the current title), then `LEFT`×2 (menu), `UP`×8 (top item = Search), `ENTER`. Netflix may use its own on-screen keyboard instead of the webOS one; then the phone keyboard can't type there. | experimental |
| Disney+ (`com.disney.disneyplus-prod`) | key macro (left menu → search) | experimental |
| Prime Video (`amazon`) | key macro | experimental |
| Spotify (`spotify-beehive`) | key macro. Spotify Connect from the phone is usually nicer. | experimental |
| NPO Start (matched by title) | key macro | experimental |
| anything else | `SEARCH` key → webOS's own search | experimental |

If an app is already open, the macro skips the splash wait. If it hits the wrong menu item, edit
the steps in `webos-remote/app/src/search.js`.

## Remote access: tv.justwallage.nl via Cloudflare Tunnel

At home the plain LAN URL is enough: no login, open to anyone on the wifi. For an https URL, which
gives a real PWA install in Chrome and also works away from home:

1. Cloudflare Zero Trust → **Networks → Tunnels → `stelplaats-hass` → Public hostname → Add**:
   hostname `tv.justwallage.nl`, service `HTTP` → `http://localhost:8765`. The tunnel runs on the
   Pi with host networking, so `localhost` reaches the add-on. Websockets pass through by default.
2. **Access → Applications → Add → Self-hosted**: domain `tv.justwallage.nl`, identity provider Google,
   policy *Allow* with the emails of Just and Suus, and a long session duration (e.g. 1 month).
   **Do this before step 1 goes live.** Without Access, anyone on the internet controls the TV.
3. Open `https://tv.justwallage.nl` on each phone, log in once, then use *Add to home screen* / *Install app*.

An app installed from the Cloudflare hostname always goes through Cloudflare, also at home. That
adds a little latency but is fine.

## API (for the UI and scripts)

- `GET /api/state`, `/api/apps`, `/api/inputs`, `/api/buttons`, `/api/health`
- `GET /api/icon/<appId>`: app icon proxied from the TV. Only icons the TV listed, so this is not an open proxy.
- `GET /api/capture.jpg`: latest mini-TV frame
- `POST /api/command`: same JSON as the websocket
- `WS /ws`: the server pushes `hello`, `state`, `apps`, `inputs`, `keyboard`, `capture`, `shortcuts` and `ambient` (movie mode). The client sends
  commands with an optional `id` and gets back `{type:'result', id, ok, data|error}`. Commands:
  - `button {name}`
  - `move {dx,dy,drag?}`, `click`, `scroll {dx,dy}`
  - `volume {action: up|down|set|mute, value?}`
  - `media {action: play|pause|stop|rewind|fastForward}`, `playPause` (toggle), `track {dir: next|prev}`
  - `launch {appId, contentId?, params?}`, `input {inputId}`
  - `text {action: insert|delete|enter, text?, replace?, count?}`
  - `power {action: on|off|screenOff|screenOn}`
  - `search {appId?, query?}`
  - `capture {on}`, `tap {x,y}` (0..1)
  - `ha {entityId}`, `toast {message}`, `refresh`

## Development

```bash
cd webos-remote/app
npm install
npm test                  # mock SSAP TV: pairing, keys, IME, status, WoL, search, capture, server, theme
node test/dev-server.mjs  # mock TV + the add-on on http://127.0.0.1:8765 (stdin: kb, kb0, off, on, play, pause, app <id>)
```

Layout: `repository.yaml` (HA add-on repository) and `webos-remote/`, which holds the add-on
(`config.yaml`, `build.yaml`, `Dockerfile`, `app/src` server, `app/public` PWA, `app/test`).

## What's verified and what's not

- Verified: everything above against a mock SSAP server that follows the real message formats
  (taken from aiowebostv, bscpylgtv, lgtv2 and the webOS IME source), plus a browser smoke test of
  the placeholder page.
- Needs the real CX:
  - pairing prompt and the extended permission manifest (falls back to the basic manifest automatically)
  - `com.webos.media` play state on webOS 5
  - the YouTube search intent
  - macro timings
  - WoL with the TV's network settings
  - whether `executeOneShot` works on this firmware, and whether DRM apps come out black (expected)
  - pointer scale for tap-to-click
- Not possible over SSAP: now-playing titles for apps.
