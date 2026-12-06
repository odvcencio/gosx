# Third-party notices

## pixelcore

Source: https://github.com/xikhar/pixelcore

Commit: `0f429331b51c02bf42aece0c371ec30704129adc`

Ported into GoSX:

- sRGB, linear RGB and Oklab conversions; palette LUT nearest-colour and
  partner searches, projection, dead zone and palette-cell pinning
  (`assets/engine/gfx/palette.js`).
- Palette snap coverage formula and its 4x4 Bayer matrix
  (`assets/engine/gfx/shaders/lut.glsl.js`, `shaders/common.glsl.js`), in an
  integer form that a GPU path can match byte for byte.
- Position-anchored Bayer and interleaved gradient noise thresholds,
  two-colour picks and ramp-step transitions (`assets/engine/paint/dither.js`).
- Frame-relative lengths, counts and fractional positions
  (`assets/engine/core/scale.js`).
- Whole-number presentation with fractional fallback on smaller surfaces
  (`assets/engine/gfx/passes/present.js`). GoSX uses browser smoothing for
  the fallback rather than the WebGL sharp-bilinear shader.
- The lit 2D depth model, scroll classes, material table, environment
  defaults and G-buffer layout (`assets/engine/gfx/depth.js`,
  `assets/engine/gfx/material.js`, `assets/engine/gfx/renderer.js`,
  `assets/engine/gfx/arealight.js`, `assets/engine/gfx/passes/gbuffer.js`,
  `assets/engine/core/scale.js`), in `render/lit2d`.
- The G-buffer clear values, layer placement, depth rule, sky gradient and glow,
  and home-view sky position (`assets/engine/gfx/passes/gbuffer.js`,
  `assets/engine/gfx/shaders/gbuffer.glsl.js`,
  `assets/engine/gfx/shaders/common.glsl.js`, `assets/engine/gfx/batch.js`),
  in the CPU reference renderer `render/lit2d/ref`.
- The quality governor's tiers and hysteresis
  (`assets/engine/gfx/governor.js`).
- The present pass's nearest-neighbour image presentation, as the lit 2D
  screen material `LitPresent`, compiled into the `lit2d` runtime chunk
  (`assets/engine/gfx/passes/present.js`, in
  `client/runtime/lit2d/shaders/present.sel`).
- A seeded random generator, integer hashing, value, fbm and Worley noise,
  and seamless-loop helpers (`assets/engine/core/rng.js`,
  `assets/engine/core/period.js`); GoSX mixes hashes with SplitMix64.
- The pooled, seeded CPU particle pool: emit cone, gravity, drag, wander,
  die, bounce and stick collisions, contact reports and the closed-form loop
  particles (`assets/engine/phys/particles.js`, `assets/engine/core/period.js`),
  in `physics/particles2d`.
- The closed-form damped spring (`assets/engine/anim/spring.js`).
- Verlet points and sticks, ropes, cloth grids, the polar pendulum, the pull
  bond and the seeded wind field (`assets/engine/phys/verlet.js`), and
  one-way follow-the-leader chains (`assets/engine/anim/chain.js`), in
  `physics/verlet`. Drag is per second, not per 60 Hz step.
- Buffered input with consume (`assets/engine/core/input.js`).
- Hitstop, timed slow motion and frame-time jitter snapping
  (`assets/engine/core/loop.js`), and the event feedback table that applies
  the largest effect once (`assets/engine/app/feel.js`).
- 2D tile collision and kinematic movers, in `physics/tile2d`: the tile kinds,
  ASCII grid parser, 45 degree slopes, one-way tops, ladders and ray walk
  (`assets/engine/world/grid.js`, `assets/engine/phys/tilemap.js`); integer
  actors and solids with sub-unit remainders, riding, pushing and squish
  (`assets/engine/phys/mover.js`); overlap zones
  (`assets/engine/phys/triggers.js`); a ride along a path
  (`assets/engine/phys/ride.js`); and the spatial hash for hitbox against
  hurtbox queries (`assets/engine/world/entity.js`). GoSX makes the tile size a
  parameter instead of the original's `>> 3`.
- The 2D camera's dead zone, look-ahead flip rule, camera zones, arena lock,
  bounds clamp and pixel-space shake (`assets/engine/world/camera.js`), as
  `camera.Rig2D`.

The licence below is copied from the reference repository's root `LICENSE`.

```text
MIT License

Copyright (c) 2026 Shikhar

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## OpenGame SDK

Source: https://github.com/opengamehq/opengame (`packages/sdk`), published as
`@opengamehq/sdk`

Version: 0.5.1

Licence: Apache-2.0 (the package's `package.json` declares it; the published
tarball carries no separate `LICENSE` file, and its `opengame-global.js.LEGAL.txt`
states that the build bundles no third-party runtime dependency).

Vendored unchanged as `client/js/vendor/opengame-sdk.ts` (the package's
`dist/opengame-global.js`, a self-contained classic script). It is built into
the `opengame-sdk` runtime chunk, which the OpenGame adapter
(`platform/opengame`) loads only inside an OpenGame frame. To update, run
`npm pack @opengamehq/sdk`, copy `dist/opengame-global.js` over the vendored
file, record the version here, and run `make build-bootstrap`.
