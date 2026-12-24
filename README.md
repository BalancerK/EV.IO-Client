# EV.IO Client

An unofficial, from-scratch game client for [ev.io](https://ev.io): worker-threaded, with its own WebGPU renderer, built to run well on low-end PCs. It plays on ev.io's official lobbies and on the player-hosted custom lobbies of the EV.IO UI Enhancer.

It is not affiliated with or endorsed by ev.io.


## Why a rewrite

The EV.IO UI Enhancer and the renderer-tests patch ev.io's own client. Measured on a CPU slowed 4× (renderer tests, `docs/WORKER-RENDERER-ANALYSIS.md`):
- ev.io's main thread is over 98 % busy, almost all of it JavaScript;
- about half of that is three.js walking the game's own scene graph;
- patches and a render worker that mirrors that scene top out around +45 %.

A client that owns its state, scene and threads, as another project does, removes the scene graph instead of mirroring it.

## Rules

1. **No ev.io content is shipped.** Maps, models, textures, sounds, fonts and branding are loaded at runtime from ev.io, as the game itself loads them. Nothing of theirs goes into this repository, a build, the extension package or the desktop app.
2. **No advantage.** The client shows what ev.io's own client shows, and nothing else from the packets: no positions of players the original would not draw, no hidden data, no aim or input assistance. It sends the same inputs the original sends.
3. **ev.io's services are used as intended.** ev.io accounts, ev.io matchmaking, ev.io servers. Login tokens are passed through, never read or stored. Everything else follows the reverse-engineering repo's scope rules (research-notes/README.md).
4. **The original client stays one switch away.** (In the UI Enhancer since 2026-12-24: F8, or a fault of ours, refreshes the page into ev.io's whole client, in the same match.) Every milestone keeps ev.io's own client as the fallback, including when the protocol version is unknown.

## Development

```
npm install
npm test                  # decoder, model readers, snapshot packing
npm run viewer            # http://127.0.0.1:5178: the recorded match, drawn by the render worker
```

The tools that open ev.io need a Chromium-based browser in `EVIO_BROWSER` and the UI Enhancer next to this repository:
- `npm run record`: records a custom-lobby match and checks our decoder against ev.io's;
- `npm run compare:readers`: checks our model readers against ev.io's on real files;
- `npm run parity`: compares our drawing with ev.io's from the same camera.

Files fetched from ev.io stay in the local, ignored `work/` folder.

## Related repositories

| Repo | What it gives this one |
|---|---|
| `research-notes` | Protocol, opcode table (1-7-1), netcode, physics, modes and maps findings |
| `EV.IO UI Enhancer` | `sim/`: the server simulation ported to the browser (packet encoding, physics, map loader); the custom-lobby transport. This client is planned to merge into it as 4.0. |
| `renderer-tests` | Measurements, the r184 port, the visual contracts of ev.io's look (toon, VSM shadows, skinning, fog) |
| `another project` | Worker architecture, WebGPU renderer, canvas HUD, adaptive quality |
