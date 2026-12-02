# webOS Phone Remote

Serves a phone remote for your LG webOS TV on `http://<home-assistant>:8765`.

1. Set `tv_host` to the TV's IP (or leave it empty to discover it while the TV is on).
2. Start the add-on with the TV on and **accept the pairing prompt on the TV** (once).
3. Open the URL on your phone and add it to the home screen.

For power-on, enable *Turn on via Wi-Fi* on the TV (CX: *All settings → Connection → Mobile
Connection Management → TV On With Mobile*), even when it uses ethernet. The TV's MAC is read once
the TV has been on; the log and *More → This TV* in the phone app show it. If it's unknown or wrong,
set `tv_mac`.

Full documentation, options and the Cloudflare Tunnel setup: see the repository README.
