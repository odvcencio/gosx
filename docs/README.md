# GoSX guides

These are the guides, by topic. The [package map](packages.md) shows where each package lives. The
[root README](../README.md) covers the framework itself (components, routing,
islands, the CLI). The [package table](../README.md#packages) lists the main packages.
The hosted docs site is gosx.m31labs.dev.

## First hour: Go to a playable Scene3D game

1. Start with the [Game kit](game-kit.md) guide to create a Go game and connect its input, update, and draw loop.
2. Add a Scene3D scene and camera, then follow [Start a WebXR session](scene3d-xr.md) only if you want headset controls; a playable desktop build needs no XR setup.
3. Use [Compare renderers](scene3d-renderers.md) to choose WebGPU with WebGL2 fallback, and [Readiness](scene3d-readiness.md) to handle loading before enabling play.
4. Run the app locally, make one input change affect the scene, and verify it in the browser before adding assets or effects. Keep [game performance](game-performance.md) and [graphics recovery](scene3d-graphics-recovery.md) handy when tuning.

- [OpenGame adapter](opengame.md): run a Go WebAssembly game on OpenGame (ready, pause, mute, player, fullscreen, events) with no JavaScript.
- [Package map](packages.md): every importable package, with its layer, stability tier and whether it has Go files for js/wasm. Generated from the tree.
- [v0.62+ capabilities developer guide](lazy-scene3d-features.md): AOT islands, streaming SSR, typed RPC, GSXR signals, HTMLSurface v2, `@scene3d` v2, Selena ABI v3 / Elio Synth, content-gated WebGPU pipelines, 64-bit floating origin, Worklet HRTF audio, motion studio, and rollback/edge deployment.
- [Stability tiers](STABILITY.md): what stable, experimental and internal-use mean.
- [Modules and dependency boundary](../MODULES.md): root core runtime dependency boundary and optional nested Go modules (including `hub/webtransport` and `netplay/webrtc`).
- [CI gates](ci-gates.md): what each check proves and how to run it.

## Guides by topic

### Browser runtime and engines

- [GoSX in the browser](browser-runtime.md), [Browser controllers](controllers.md), [Island events](island-events.md), [Page commands](commands.md)
- [Browser services for Go/WASM engines](browser-services.md), [Engine workers](engine-worker.md), [Loops in a Go WASM engine](engine-frame-loop.md)
- [Embed GoSX apps in iframes](embedded-apps.md), [Cross-frame shared signals](cross-frame-signals.md)
- [Hub observers](hub-observers.md), [Hub snapshots](hub-snapshots.md), [Hubs across servers](hub-backplane.md), [Coordinated shutdown](shutdown-hooks.md)
- [Expression language](expressions.md), [Expression support matrix](expression-support-matrix.md)
- [Source-owned UI recipes](ui-recipes.md), [Workbench controls](workbench.md), [Immutable asset caching](immutable-asset-caching.md)

### Scene3D

- [Simulate smoke in Scene3D](scene3d-smoke.md), [Compare cloth, soft bodies and contact](scene3d-deformables.md)
- [Edit a scene in Studio](scene3d-studio.md), [Load compressed glTF assets](scene3d-codecs.md), [Start a WebXR session](scene3d-xr.md)
- [Stream geometry and textures](scene3d-streaming.md), [Stream splats](scene3d-splat-streaming.md), [Compare renderers](scene3d-renderers.md), [Run benchmarks](scene3d-benchmarks.md)
- [v1 support contract](scene3d-v1-support.md), [Selena materials](scene3d-selena.md), [Shadows](scene3d-shadows.md), [Image quality: TAA, auto exposure, depth of field](scene3d-image-quality.md), [Decals](scene3d-decals.md), [Overlays](scene3d-overlay.md), [Text](scene3d-text.md)
- [Terrain, scatter, wind and shorelines](scene3d-terrain.md), [Crowds](scene3d-crowd.md), [Crowds on a moving parent](scene3d-crowd-motion.md), [Particle bursts](scene3d-particle-bursts.md), [Ribbons](scene3d-ribbons.md), [Deformable physics](scene3d-deformable.md), [Gaussian splats](scene3d-splats.md)
- [Character animation](scene3d-animation.md), [Clip frames](scene3d-clip-frames.md), [Post effect parameters](scene3d-post-effect-params.md), [Readiness](scene3d-readiness.md), [Timelines](scene3d-timeline.md), [Hierarchical spin](scene3d-group-spin.md), [Shared motion and shader surfaces](motion-transport.md)
- [Prepare selected models](scene3d-model-preparation.md), [Graphics recovery and adaptive quality](scene3d-graphics-recovery.md)
- [Powered vessels, decks and cutaway](scene3d-powered-vessels.md), [Sail a model](scene3d-vessel.md), [Query the ocean surface](scene3d-ocean-query.md), [Water wakes](scene3d-water-wakes.md)

### Games and simulation

- [Game kit](game-kit.md), [Static game export](static-game.md), [Game performance](game-performance.md), [Lit 2D wire format](lit2d-wire-format.md), [Lit 2D reference renderer](lit2d-oracle.md)
- [Deterministic simulation](deterministic-simulation.md), [Netplay](netplay.md), [Rooms](rooms.md)
- [Characters, queries and triggers](physics-character.md), [2D tile physics](physics-tile2d.md), [Ragdolls and the ragdoll director](physics-ragdoll.md), [Team AI](team-ai.md), [Game replay](game-replay.md)
- [Game feel and time controls](game-feel.md), [Input buffer](input-buffer.md), [2D particles](particles2d.md), [2D camera rig](camera-2d.md), [Ropes, cloth and chains](verlet.md)
- [Audio](audio.md), [Speech](audio-speech.md), [Placeholder sound effects](audio-fallback.md)

### Operations and measurement

- [CI gates](ci-gates.md)
- [Docs site operations](docs-site-operations.md), [Performance measurement availability](performance-metrics.md), [Signing Windows desktop packages](desktop-code-signing.md)
- Telemetry: [typed activities](telemetry-activities.md), [declarations](telemetry-activity-declarations.md), [events](telemetry-activity-events.md), [lifecycle](telemetry-activity-lifecycle.md), [participants](telemetry-participants.md), [records](telemetry-records.md), [memory sink](telemetry-memory-sink.md), [adapters](telemetry-adapters.md)

Do not add specs, plans, roadmaps or reports here. This folder holds user
guides and references only.
