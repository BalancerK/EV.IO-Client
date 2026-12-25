# EV.IO Client

An unofficial, from-scratch game client for [ev.io](https://ev.io): worker-threaded, with its own WebGPU renderer, built to run well on low-end PCs. It plays on ev.io's official lobbies and on the player-hosted custom lobbies of the EV.IO UI Enhancer.

It is not affiliated with or endorsed by ev.io.

## Download

**[EV.IO Client for Windows](https://github.com/BalancerK/EV.IO-Client/releases/latest)**: take the `EV.IO-Client-Setup-….exe` and run it. It opens ev.io with this client and the EV.IO UI Enhancer built in, and keeps itself up to date.

- Windows may warn about an unknown publisher: the installer is not code signed. "More info", then "Run anyway".
- F11: full screen. F5 or Ctrl+R: refresh. F8 in a match: ev.io's own client and back. F10: version and updates.
- **Unlimited FPS** is in ev.io's Settings, under Experimental Features.

## FAQ

**Why a new client?** ev.io's own client is limited by the processor: on a slow one its main thread is over 98 % busy, and about half of that is walking the game's own scene. Patching it helped by about 45 % at most. This client keeps its own game state and drawing in separate threads, so a weak PC has much less to do.

**Does it give an advantage?** No. It shows what ev.io's own client shows and nothing else: no players the original would not draw, no hidden data, no aim or input help. It sends the same inputs.

**Does it contain anything of ev.io's?** No. Maps, models, textures, sounds, fonts and branding are loaded from ev.io while you play, as the game itself does. None of it is in this repository or in the app.

**Is my account safe?** You use ev.io's own login, matchmaking and servers. Login tokens are passed through, never read or stored.

**Can I go back to ev.io's own client?** Yes: F8 refreshes the page into it, in the same match, and back again. It also takes over if something goes wrong here, such as no WebGPU or a new ev.io version.

**Where can I play with it?** In ev.io's official lobbies and in the custom lobbies of the [EV.IO UI Enhancer](https://github.com/BalancerK/EV.IO-UI-Enhancer). In Chrome it is part of that extension: "WebGPU accelerator" under Experimental Features.

## Development

```
npm install
npm test                  # decoder, model readers, snapshot packing
npm run viewer            # http://127.0.0.1:5178: the recorded match, drawn by the render worker
```

The desktop app is `apps/desktop` (`npm install` and `npm run dist` there; `npm run release` publishes a version).

The tools that open ev.io need a Chromium-based browser in `EVIO_BROWSER` and the UI Enhancer next to this repository (or its folder in `EVIO_UI_ENHANCER`):
- `npm run record`: records a custom-lobby match and checks our decoder against ev.io's;
- `npm run compare:readers`: checks our model readers against ev.io's on real files;
- `npm run parity`: compares our drawing with ev.io's from the same camera.

Files fetched from ev.io stay in the local, ignored `work/` folder.

## Related repositories

- [EV.IO UI Enhancer](https://github.com/BalancerK/EV.IO-UI-Enhancer): the browser extension, with the custom lobbies this client plays on.
- [EV.IO Custom Server](https://github.com/BalancerK/EV.IO-Custom-Server): the same game server on its own.

## License

[MIT](LICENSE), © 2026 BalancerK. It covers this project's own code. ev.io, its name, its game code and everything it serves belong to their owners. Libraries (three.js, @msgpack/msgpack, Electron, electron-updater, koffi) keep their own licenses.
