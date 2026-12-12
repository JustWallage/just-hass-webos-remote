# Changelog

## 0.11.1

- Slider on the speakers: keeps showing the level you dragged to until the IR board has worked
  through its queue (it now paces steps with its own, slower, tunable gap).

## 0.11.0

- **Movie lights** (was Movie): the label says what it switches. `movie_mode_entity` may be a script,
  which is run instead of toggled (here: script.movie_lights_toggle, movie mode <-> normal lights).
- Volume pill: the pressed glow of − / + (and mute) is rounded on the inner side too.
- Back button: just the arrow and the word, no circle behind the arrow.
- Top-row buttons are as wide as their label, so a longer label doesn't run into its neighbours.

## 0.10.2

- Fix: the Home Assistant API was never reachable (the base image's init kept the Supervisor token
  from the app), so the movie-mode theme and the Movie button were off. The token is now read from
  s6-overlay's environment files.

## 0.10.1

- The log says at start whether the Home Assistant API is reachable.

## 0.10.0

- **Movie** button in the top row (between Screen off and More): toggles Home Assistant movie mode
  (`movie_mode_entity`, default `theme_entity`) and lights up while it's on. Also a `movie` command
  for the API, so a TV remote key can trigger it.
- Speakers behind optical out can report a volume level (`speaker_volume_url`, e.g. the Sharp IR
  board's estimate): the slider shows it on the speakers' own scale and walks to a dragged level in
  single steps through the TV. The TV refusing those steps is no longer shown as an error.
- Slider: a tap in the middle mutes.

## 0.9.4

- The volume pill shows on every screen, also *Can't reach the remote* and the pairing prompt.
- *Check again* button under the power button: looks for the TV right away (reloads the page when
  the page itself has lost the add-on).

## 0.9.3

- Mute moved into the middle of the volume pill (also on the *TV is off* screen). The top row has
  **Screen off** in its place; it turns into **Screen on** while the screen is off.
- Touchpad scroll strip: a tap on the ▲ or ▼ end scrolls one notch, like one click of the Magic
  Remote wheel. Dragging the strip works as before.

## 0.9.2

- The − / + volume pill also shows on the *TV is off* and *Connecting…* screens, in exactly the
  spot it has on the remote, so you can change the volume before the remote has found the TV
  (while connecting it goes to the add-on over plain HTTP).
- Mute reaches the speakers: with sound out over optical the TV refuses mute and, unlike volume
  up/down, tells nothing on the TV about it. New option `mute_fallback_url`: when the TV refuses
  mute, the add-on POSTs there instead (e.g. `http://192.168.2.15/button/Mute/press`, the Sharp IR
  board). With TV speakers the TV mutes as before and the URL isn't used.

## 0.9.1

- remote.local is only announced on the home network, not on Home Assistant's internal Docker
  network (0.9.0 also announced it there).

## 0.9.0

- Volume is now a − / + pill instead of the slider: tap for one step, hold to keep going. The
  steps still go to the TV, so they follow whatever the TV plays through (the Sharp today). The
  slider is still there: set the new option `volume_control` to `slider` to bring it back.
- The remote is at **http://remote.local**: the add-on answers that name on the network itself (mDNS),
  so the address keeps working if the Pi's IP changes, and also serves the app on port 80, so no
  `:8765` is needed. Options `mdns_name` (default `remote`, empty = off) and `listen_port_80`.
  `http://<pi-ip>:8765` keeps working. The command API works there too, e.g. `POST
  http://remote.local/api/command` with `{"type":"volume","action":"up"}` for phone shortcuts.
- Updates show up at once: the page's scripts and styles are no longer cached for an hour, so a new
  version can't load with an old script.

## 0.8.0

- After *Turn on*, the remote shows after 3 seconds instead of waiting until the add-on has heard
  from the TV (that could take up to a minute while the TV was already on). A small status chip
  under the title says what the add-on sees: *TV on*, *Turning on…*, or *TV not answering · tap to
  retry* (tap sends the wake signal again). A press the TV can't take yet says it is still turning
  on. If the TV hasn't answered after 2 minutes, the phone goes back to the off screen.

## 0.7.0

- The Home button opens our own home app (`nl.just.home`) instead of LG's home screen. New option
  `home_app` (empty = LG's home again). If that app isn't on the TV or doesn't start, Home presses
  the TV's own Home key as before. The now-playing card shows *Home screen* for it.
- Spotify is on the app row. The row now fits up to five favourites next to *All apps*; installs
  that still have the old default favourites get the new list automatically.

## 0.6.0

Fixes from the power test on the CX (TV on Wi-Fi, Quick Start+):

- The remote notices when the TV is off. The TV goes to sleep without closing the connection, so
  0.5.0 kept showing the remote (and its power button kept sending *off*). The add-on now pings
  the TV every 2 seconds and marks it off after one missed answer, and it drops the connection as
  soon as the TV reports it is going to standby (also when turned off with the Magic Remote).
- No more delayed "phantom" presses. Presses sent to a sleeping TV used to wait in the network
  stack and all fire when it woke. Now presses are refused while the TV doesn't answer, and a dead
  connection is reset so nothing is left queued.
- Power off always ends on the off screen: the phone switches at once, and the add-on counts it as
  off even when the TV disappears before it answers. For 8 seconds after that it doesn't treat a
  TV that is still shutting down as on.
- Off screen: the phone asks the add-on every 2 seconds whether the TV came on (wake signal, Magic
  Remote) and switches to the remote only once the TV has answered and reports itself on. A TV in
  standby that still accepts a connection stays *off*. While waiting after *Turn on* it keeps
  watching instead of giving up after 25 seconds.
- Power on: the TV's MAC is read from the host's ARP table (the interface it really talks on), so
  a TV on Wi-Fi gets its Wi-Fi MAC first; the MACs the TV reports are still woken too.

## 0.5.0

- D-pad joystick: hold a finger anywhere on the D-pad and drag in a direction (more than about
  24px) to press that arrow. The first press goes out at once and it keeps repeating while you
  hold, faster the further you drag. Drag the other way to switch, back to the middle to pause,
  let go to stop. A drag never presses OK. A small dot follows your finger, the active arrow lights
  up and the phone gives a short buzz per press.
- Taps on the arrows and OK work as before; holding an arrow still keeps repeating it as before.
  The old one-shot swipe on the D-pad is now part of the joystick.

## 0.4.0

Second round from the real-TV test:

- Now-playing card: its content starts on the same 16px edge as the rest of the remote.
- Keyboard bar: typed text starts where the placeholder was (left). Long text scrolls so the end
  stays visible, with the cut-off start faded.
- Mini TV is a tab again. 0.3.0 hid it while the `mini_tv` option was off, which was the default.
  The option is gone: capture only runs while the tab is open. The tab says when the picture is
  loading, black (DRM) or refused by the TV.
- Search button removed: it did nothing in YouTube and Netflix on the CX, and no cause could be
  confirmed without the TV. The now-playing card takes the whole row. The phone keyboard still
  opens by itself when a TV text field gets focus.
- Power on: uses the MAC of the interface the TV is connected on (0.3.0 always took the wired
  one) and wakes the other MAC too. Sends to the configured broadcast, every subnet broadcast of the
  host and the TV's IP, on ports 9 and 7, 5 rounds. The add-on log shows the MAC and each wake.
  The phone shows *Turning on…*, then a hint about the TV setting if the TV doesn't answer.
  *More → This TV* shows model, address and the MAC in use.

## 0.3.0

Fixes from the first test on the real TV:

- Volume slider: the fill is exactly the volume; at 0 there is no fill at all.
- Play/pause is a real toggle. Apps that don't report their play state (Spotify) use the state of
  the last play/pause sent, so the button pauses and shows the pause icon while playing.
- Next/previous skip tracks instead of seeking: they send CHANNELUP/CHANNELDOWN (new option
  `track_skip`, `seek` brings back the old behaviour).
- Search: YouTube opens its search page through a launch URL; Netflix leaves the player first
  instead of pressing keys inside it.
- Keyboard: no more sheet with a visible text field. A hidden field raises the phone keyboard and a
  small bar at the top shows what you type. The layout no longer shrinks or gets cut off when the
  keyboard opens or closes; Back while typing just closes the keyboard.
- The remote fills the whole phone width with bigger buttons and D-pad and smaller gaps; side
  margins only on screens too short for that.
- Apps row: All apps is now the last button.

## 0.2.0

- The phone app in its final design: Greenhouse colours, the big D-pad, Back + volume and
  Search + now-playing (with play/pause) at the bottom, *All apps* plus favourites (Netflix, YouTube,
  Videoland, NPO Start), More sheet with every key, inputs, screen off, HA shortcuts and theme.
- Dark theme follows Home Assistant movie mode (`theme_entity`).
- Status now says whether the app is a music app (skip buttons only there).

## 0.1.0

- First version: SSAP backend (pairing, all remote keys, touchpad, keyboard with auto-open, volume,
  apps with icons, inputs, live status, Wake-on-LAN, per-app search, experimental mini live TV,
  optional Home Assistant shortcuts). Placeholder UI until the design is picked.
