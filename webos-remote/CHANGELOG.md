# Changelog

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
