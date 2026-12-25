# Scene3D image quality

## Preview a material without setting up lights

In the browser, a standard material with no lights or lighting environment gets a cool sky and a softer warm reflection from below. Both WebGPU and WebGL2 use the existing hemisphere shader. The preview needs no environment texture, shadow pass or light slot.

Add a light or supply your own environment to replace the preview. For a deliberately dark scene, set the ambient color to black. Unlit materials keep their authored color.

## Give a surface relief

Use one linear texture for occlusion, roughness and metalness. Add a height
texture when light should catch a seam or a groove as the camera moves.

```go
surface := scene.StandardMaterial{
    Texture:       "/textures/tile-color.png",
    NormalMap:     "/textures/tile-normal.png",
    ORMMap:        "/textures/tile-orm.png",
    HeightMap:     "/textures/tile-height.png",
    ParallaxScale: 0.035,
}
```

WebGPU and WebGL2 read red for occlusion, green for roughness and blue for
metalness. `ORMMap` takes precedence over the three individual maps. Keep the
packed data and height in linear space. A separate height texture uses red.
If you pack height into the ORM alpha channel, omit `HeightMap`.

White is the top of the surface. Black is the deepest point. Start with a
small `ParallaxScale` in UV units. Zero turns off the height search and the
renderer caps positive values at 0.15. The shader follows the view ray
through the height field, refines the intersection, and checks for local
shadowing along the light direction. It offsets texture coordinates. The
mesh outline, picking surface and collision shape stay unchanged.

For dielectric highlights, use `SpecularIntensityMap` for linear intensity
in alpha and `SpecularColorMap` for sRGB tint. These can share a texture
when its RGB and alpha channels hold the two different signals.

## Inspect a running scene

Set `Inspector: scene.Bool(true)` on `scene.Props` to open the Scene3D
inspector alongside the canvas. Try changing roughness or relief scale
while the light stays fixed. Toggle effects individually to identify which
pass changes the image. On WebGPU the inspector can show intermediate
textures such as depth, surface normals, shadow cascades and probe lighting.
A view needs its source pass to run. GPU timings require timestamp queries
on the active device. Use a separate run with the inspector closed when
measuring the cost of your production scene.

## Shape a reflection with a rectangular light

Aim the panel at the surface you want to light. For a surface in the XY
plane at the origin, try a vertical strip facing the surface.

```go
scene.RectAreaLight{
    Position: scene.Vec3(0, 0, 3), Direction: scene.Vec3(0, 0, -1),
    Color: "#ffffff", Intensity: 2, Width: 3.8, Height: 0.38,
}
```

For this direction the width follows Y and the height follows X. Swap
them to turn the reflection sideways. Rotate the light to face positive Z
and the surface falls outside its emitting side.

Both browser renderers integrate the panel shape for diffuse light.
For isotropic GGX highlights they use a fitted linearly transformed
cosine (LTC) table. WebGPU uses a 64 × 64 table in 64 KiB of GPU memory.
WebGL2 fits 31 × 31 samples into the existing lighting uniform block
and shares the table across panels. The first panel uploads the table
when it becomes available. Anisotropic highlights and frames rendered
before the table loads use a representative point on the panel.

`Range` fades a panel out at that distance from its centre; 0 means no limit.
`Decay` changes how the panel dims beyond 1 unit: 2 (the default) is the
falloff of the panel itself, and `scene.Zero` stops it from fading. Point and
spot lights use `Decay` the same way with or without a `Range`; their default
is 2 and their default `Range` is no limit.

## Add disk and tube lights

`Environment.AreaLights` takes up to 32 rect, disk and tube lights. Both
browser renderers draw them; a WebGL2 device with fewer than 1024 fragment
uniform vectors draws the first 8. The native renderer draws them all, and gives each
`CastShadow` a shadow map of its own.

```go
scene.Environment{AreaLights: []scene.AreaLight{{
    Shape: scene.AreaLightTube, Position: scene.Vec3(0, 2, 0),
    Tangent: scene.Vec3(1, 0, 0), Width: 2, Radius: 0.08,
    Color: "#ffd9a0", Intensity: 6, CastShadow: true,
}}}
```

`Color` is a hex or `rgb()` colour. An unknown colour or shape is reported in
the console. `CastShadow` casts from the centre of the light, within 77 degrees
of where it faces, and takes one of the two shadow maps that directional and
spot lights share. When those lights hold both, the area light casts no shadow
and the console says so. Terrain and crowds receive area lights too.

## Draw hair strands

`HairSSSConfig.Strands` are ribbons shaded with a Marschner model and lit by
the first directional light, on WebGPU and WebGL2.

```go
scene.Environment{HairSSS: &scene.HairSSSConfig{
    Enabled: true,
    Strands: []scene.HairStrand{{Points: []scene.Vector3{
        scene.Vec3(0, 1.4, 0), scene.Vec3(0, 0.7, 0.2), scene.Vec3(0, 0, 0.3),
    }}},
    HairMaterial: &scene.HairMaterial{Melanin: 0.3},
}}
```

Setting any of `HairMarschner`, `Subsurface` or `LTCAreaLights` runs only the
ones set. With none of them, all three run. Subsurface scattering
needs WebGPU or the native renderer.

## Add directional ambient light

A probe can make surfaces facing positive X look warmer and surfaces facing
negative X look cooler. This example uses a constant term and one directional
term. The probe is global and needs no texture.

```go
scene.LightProbe{
    Color: "#ffffff", Intensity: 1,
    Coefficients: []scene.Vector3{
        scene.Vec3(1, 1, 1), scene.Vec3(0, 0, 0),
        scene.Vec3(0, 0, 0), scene.Vec3(1, 0, -1),
    },
}
```

For a baked probe, supply linear RGB radiance in the real spherical
harmonic basis. The nine terms use the order 1, Y, Z, X, XY, YZ, 3Z² − 1,
XZ and X² − Y². WebGPU and WebGL2 combine the probes and apply the
diffuse cosine kernel once when packing the coefficients. The PBR shader
evaluates them at the shaded world normal. Omitted terms contribute zero.
Clear the entire list for a flat ambient light.

## Display color

The built-in lit material shaders work in linear light. On a direct render, the material shader applies the tone curve and writes sRGB to the standard display target. With a tone-mapping post effect, the material shader writes linear radiance to the HDR target and the post pass applies the curve and the sRGB transfer. Both paths use the same transfer within each browser backend.

`Environment.VolumetricFog` and `Environment.Haze` draw into the HDR target too. An effect does not change how bright lit objects are, also without a `scene.Tonemap` in `PostFX`:

- `Vignette`, `ColorGrade`, `FXAA`, `SMAA`, `Sharpen`, `Grain`, `TAA` and `WBOIT` work on the display colors that the scene has without effects.
- `Bloom`, fog, haze and the other effects work on linear light. When such an effect runs, GoSX adds the environment's tone curve and exposure after it, and before the effects of the first group at the end of the chain. A scene made only of points, particles, lines, ribbons or splats gets no added curve, because these write display colors. In a scene that mixes them with lit objects, the added curve makes them brighter.
- On a background near white (above 230 of 255 in one channel) and without a sky, `Bloom`, `DOF`, `SSAO`, `GTAO`, `SSR`, `ContactShadows` and `MotionBlur` work on display colors too. Linear light for such a background is so bright that edges in front of it would lose their antialiasing.

Put a `scene.Tonemap` in the chain to choose another curve, another exposure or another place. A chain with a `scene.CustomPost` gets no added curve: your shader receives linear light, so convert it there or add a `scene.Tonemap`.

- Linear (`linear` or `none` on the environment), ACES and Reinhard use the piecewise sRGB transfer. The linear segment below `0.0031308` preserves levels just above black. Dark surfaces can look darker in scenes that were graded against the old gamma approximation.
- The Hejl-Burgess-Dawson `filmic` curve already returns display values. GT applies the sRGB transfer in its tone-mapping pass and dithers the result by up to half an 8-bit code.
- The renderer decodes the authored sRGB background when it inverts the tone curve for an implicit transmission pass. This keeps a flat background at its authored display values.

`Props.WebGPUColorSpace: "display-p3"` configures a Display P3 canvas whenever the frame has a tone-mapping pass, which converts to it, so authored colors look the same. A frame without that pass holds only sRGB colors and keeps the sRGB canvas, so the setting adds no tone curve. `Props.WebGPUToneMapping: "extended"` uses a float canvas on a high-dynamic-range screen and lets light above 1 rise to `OpticsConfig.EDRHeadroom` times standard white (default 4); on a standard screen it changes nothing. An AgX atmosphere pass without Optics keeps standard range. WebGL2 draws sRGB and standard range. `Props.CanvasAlpha: scene.Bool(false)` makes the canvas opaque on both backends.

A change to `Environment.ToneMapping` or `Environment.Exposure` while the scene runs updates the tone-mapping pass made from them. An authored `Tonemap` effect keeps its own values.

DisplayWedge renders 60 opaque emissive patches with known linear RGB values, including samples on both sides of the sRGB breakpoint and highlights above white. It compares WebGL2 canvas pixels and WebGPU attachment readback to an independent reference within one 8-bit code per channel. It checks linear, ACES, Reinhard and filmic on both output paths, and GT in the HDR pass. The fixture checks the dispatched passes because GoSX promotes an authored environment tone curve to an HDR post effect when it lowers the scene. The test needs Chrome with SwiftShader and the current generated client bundles.

```sh
GOSX_E2E_CHROME=/path/to/chrome GOSX_REQUIRE_CHROME=1 \
  go test -tags e2e ./e2e -run '^TestScene3DDisplayWedge$' -count=1
```

## Profile the desert museum

Select **Desert museum** on `/demos/scene3d-bench`. The 12-second Go-authored camera move crosses the sandstone landscape, passes through the shaded entrance, and settles on an ammonite exhibit. The controls pause, resume and replay the move. With reduced motion enabled, the scene starts still and the button shows the interior.

Select **Full HD WebGPU** to render a fixed 1920 × 1080 canvas and HDR scene target. CSS fits the canvas into the page. The responsive view follows the available display size and supports WebGL2. The benchmark fixes the quality settings and uses one geometry sample with temporal anti-aliasing, along with cascaded sun shadows, a shadowed exhibit spot, auto exposure, bloom and GT tone mapping.

The terrain and fossil GLBs have separate meshopt streams and embedded material maps. The façade, approach walls and east gallery wall share a Selena StoneBands material. The loader preloads the critical models and can warm the renderer while they load. The gallery reveals the canvas and starts the timeline when it submits a usable frame, which can use a coarse StoneBands texture while the finest mips arrive.

The WebGPU museum uses two local lighting captures, near the entrance and the exhibit. Append `&probes=off` to switch to the scene-wide lighting with the same materials, lights, exposure, and camera. Compare the floor and bronze trim for reflections and the shaded walls and fossil for diffuse bounce.

Select **Many-light museum** or append `&lights=stress` to add 96 ceiling spots and 72 low accents, for 174 lights in total. Append `&clustered=off` to time the forward light loop with the same lights, shadows, probes, effects, and camera. Alternate the two modes with a cleared HTTP cache on the same adapter.

Rebuild the mesh and material assets from the repository root.

```sh
go run ./examples/gosx-docs/app/demos/scene3d-bench/buildasset \
  -out examples/gosx-docs/public/models/scene3d-bench
```

For a local preview, start `GOSX_ENV=development go run ./cmd/gosx dev ./examples/gosx-docs`. To measure compressed delivery and startup together, build and run the production artifact.

```sh
go run ./cmd/gosx build ./examples/gosx-docs
SESSION_SECRET="$(openssl rand -hex 32)" ./examples/gosx-docs/dist/run.sh
```

Use native WebGPU Chrome on the target adapter. Start each run with a fresh HTTP cache and the default motion preference. When you attach `gosx perf` to an existing test browser through `CHROME_WS_URL`, clear that test profile's HTTP cache between runs.

```sh
go run ./cmd/gosx perf 'http://localhost:8080/demos/scene3d-bench?workload=daylight-interior&resolution=1080p&backend=webgpu' \
  --wait-for '#bench3d-gallery[data-state="complete"]' --timeout 90s \
  --assert 'scene_failed_resources == 0' --assert 'gpu_total_p95 > 0' --json > museum.json
```

1. Check `scene.mounts[0]` for the WebGPU backend and 1920 × 1080 canvas. Its attributes record the actual sample count and HDR format. Compare runs on the same browser, adapter, and rendering configuration.
2. Read `firstCompleteFrame.afterNavigationMs` for the fully settled frame and check its `failedResources`. Compare the time of the `gosx:scene3d:first-usable-frame` event and the resource waterfall to see when the preview appeared and when the largest mips finished loading. The timeline chunk is requested when playback starts.
3. Compare `scene.gpu.passes` to find the expensive work inside the frame. Read `scene.cpuRenderSubmit` for CPU render submission and `scene.presentation` for browser animation-frame intervals. Repeat the move at least three times before comparing timing percentiles and their ranges.
4. Use `--trace` on a separate diagnostic run to inspect `gosx:gallery:start` and `gosx:gallery:complete`. Use the responsive view with `--mobile pixel7` to check the narrow layout. Measure mobile GPU time and memory on a physical phone.

### Bake and inspect StoneBands

Append `&detail=rgba8` to compare the same StoneBands shader and mip data without BC7 compression or streaming. Append `&detail=off` to load the original sandstone color and normal maps. Compare the façade from the approach and the east wall as the camera enters the gallery. The material projects a single repeating texture along the three world axes, so layers continue across the approach walls and façade corners. It uses the same PBR lighting as other Scene3D materials, including the gallery's local probes.

Elio builds a periodic height field on WebGPU and filters its mips as linear data. StoneBands reads signed surface slopes from RG, height from B and half the mean squared slope from A. When a mip averages out fine slopes, the remaining slope variance increases roughness.

Pass a `scene.SelenaMipStream` as the texture uniform to opt into streamed BC7. Its `PreviewURL` supplies the 64 × 64 level and all coarser levels. Its `RefinementURL` supplies the 256 × 256 and 128 × 128 levels. Use linear BC7 KTX2 files with matching `GoSXMipChain` metadata and supply the complete linear RGBA8 KTX2 as a `scene.SelenaTexture` in `Fallback`.

Scene3D uses `bc7-rgba-unorm` when the WebGPU device enabled `texture-compression-bc`. It first uploads the preview as a small texture and fetches the refinement after the preview frame submits. It binds the complete chain together on a later frame and retires the preview texture after submission. The shader samples both stages with the same trilinear sampler. WebGL2 and WebGPU devices without BC support fetch the RGBA8 asset. If a stage fails, Scene3D tries the RGBA8 asset and keeps any usable preview visible while it loads.

Rebuild the texture with Elio and a WebGPU-capable Chrome. Rebuild the embedded Selena artifact after editing the material source.

```sh
go run ./examples/gosx-docs/app/demos/scene3d-bench/buildasset \
  -detail -detail-bc7 -elio elio -out examples/gosx-docs/public/models/scene3d-bench
go run ./cmd/gosx selena build ./examples/gosx-docs/app/demos/scene3d-bench/materials
```

The bake accepts `CHROME_WS_URL` for an existing test browser. The browser must be able to reach the baker's loopback HTTP origin. The RGBA8 container records the kernel's SHA-256 and seed. Run only `-detail-bc7` to encode the existing RGBA8 mips without running the browser bake again. Test both versions with `go test ./examples/gosx-docs/app/demos/scene3d-bench/buildasset`. The tests check wrapped slopes, mip averages, BC7 chain integrity, and the error in GGX roughness derived from the compressed slopes.

## Local irradiance and reflection probes

Add up to four `scene.EnvironmentProbe` entries to `Environment.Probes`. Each entry supplies a unique `ID`, a world-space capture `Position`, an axis-aligned `Influence` box, and an `EnvironmentIBL` set of linear KTX2 products. Use a Lambert irradiance cube, a GGX radiance cube with roughness increasing through the mips, and the split-sum BRDF LUT from the IBL baker. The probes can share one LUT with each other and the scene-wide environment. Radiance cubes in the same scene must match each other in dimensions and mip count. The same applies to the irradiance cubes.

Assign the baked `scene.EnvironmentIBL` products and position the capture inside the room.

```go
environment.Probes = []scene.EnvironmentProbe{{
    ID:       "gallery",
    Position: scene.Vec3(0, 1.6, -3),
    Influence: scene.ProbeBounds{
        Min: scene.Vec3(-4, 0, -8),
        Max: scene.Vec3(4, 3.5, 0),
    },
    BlendDistance: 0.4,
    IBL:           galleryIBL,
}}
```

For an enclosed space, set `Projection` to a box following the room's surfaces and place the capture position inside it. With no projection box, the influence box serves both purposes. Place influence boundaries at partition walls and use `BlendDistance` to fade toward the scene-wide environment. Overlapping volumes share the indirect-light contribution. Reflections inside the projection box use the world-space shading point and bounce direction to look up a direction from the capture position. `Intensity` defaults to one. Set it to zero to disable a probe.

WebGPU's built-in PBR materials sample the local products per fragment, and so does the native renderer. WebGL2 falls back to the scene's global IBL, environment map, or ambient lighting. Keep that fallback authored for rooms that must remain readable in both backends. The probe asset chunk is fetched only when the WebGPU renderer encounters probes. Failed products leave their share of lighting to the remaining volumes and the global environment. Check the mount's `data-gosx-scene3d-probes-active`, `-pending`, and `-failed` attributes to see which resources became usable.

## Clustered lighting

Set `Environment.ClusteredLighting = true` on a Scene3D view with many local lights and prefer WebGPU. Give point and spot lights finite positive `Range` values that match their intended coverage. Each fragment in the main PBR view uses its tile and depth slice to find an ordered light list. Global lights and lights without a finite range enter every list.

The Elio builder runs two compute passes before the main view. The first reads the existing packed light and view buffers and projects point and spotlight bounds. The second tests those bounds, the range sphere and the spotlight cone against each cell. The cell volumes include room for float precision and TAA jitter. Perspective cameras use logarithmic depth slices. Orthographic cameras use linear slices.

Elio stores two 16-bit light IDs in each word. Each cell has room for 64 lights, or 128 lights when the view has more than 128 lights. A cell that exceeds its capacity uses the full authored light loop. All paths preserve authored light order and the original shadow slots.

Scene3D uploads the Elio grid parameters again when the projection or viewport changes, or when the view changes list capacity. A moving camera with the same projection can rebuild the lists from the view buffer. An unchanged camera, projection and light set can reuse the grid. Editing a light uploads the affected span of the separate light buffer.

The CPU builder supplies packed lists while the Elio pipelines validate or if the compute path fails. The CPU grid defers to forward below 16 lights or when the view is too dense or exceeds 262,144 references. Planar reflections use the full forward loop. WebGL2 uses its own forward light budget. Indirect lighting from environment probes works independently of the light lists.

The mount's `data-gosx-scene3d-light-clustering` attribute records the mode and `data-gosx-scene3d-light-cluster-builder` identifies the active builder. The `-cluster-upload-bytes` counter records CPU-built list transfers and `-cluster-input-bytes` records Elio parameter and header writes. The `-cluster-build-ms` attribute measures CPU work, including command encoding in Elio mode. GPU pass telemetry includes `clusterMS` for a timestamped Elio build. The CPU grid reports its mean and maximum list lengths. Use the timestamps, CPU submit times and cumulative transfers to profile a full camera move.

## Enabling temporal and depth effects

These three effects ship in a separate script for each renderer, which the
page fetches together with the renderer, so the first frame already uses them.
A page downloads that script only when one of its scenes declares `TAA`, `DOF`
or `Environment.AutoExposure`. `MotionBlur` also pulls in the WebGPU script,
because WebGPU motion blur reads the TAA motion vectors. Scenes without these
effects download none of this code.

To blur a moving batch with a fixed camera, place `scene.MotionBlur{}` before
`scene.TAA{TrackInstances: true}` in the post chain. Keep each batch ID and
the order of its instances stable. Both browser backends compare the current
transform with the previous transform in the same slot. A new slot starts
with camera motion. Blended movers mark the reactive mask so TAA can reduce
the weight of history there. WebGL2 needs floating-point targets for object
velocities. The WebGPU compute upscaler keeps the tracking setting when it builds
its velocity input. When the renderer supplies velocities directly, the
upscaler reads that texture and skips the extra pass.

The page decides from each scene's initial props. An effect that a later
`SetPostEffectsCommand` adds to a scene that started without it falls back:
`taa` draws as FXAA, `dof` passes the image through and auto exposure stays
off. Declare the effect in the initial props to get it.

When the adaptive quality governor suppresses post effects, a chain that keeps tone mapping also keeps
its anti-aliasing: `taa` and `smaa` are dropped and one `fxaa` pass stands in for them, unless the chain already has `fxaa`.

## Temporal anti-aliasing

Add a `taa` post effect to smooth thin edges, foliage and specular sparkle that
FXAA cannot hold still. The renderer shifts the camera by a sub-pixel amount
each frame and blends each pixel with its history.

```go
PostFX: scene.PostFX{Effects: []scene.PostEffect{
    scene.Tonemap{Mode: scene.TonemapACES},
    scene.TAA{HistoryWeight: 0.9, ClampGamma: 1.25},
}},
```

| Backend | What TAA does |
|---|---|
| WebGPU | Resolves the linear HDR image before the post chain, except for ambient occlusion and reflections listed first. Static surfaces reproject through depth; moving retained meshes and skinned meshes draw motion vectors. Blended particles and pixels near an ocean or pool surface keep less history, because they move without depth. |
| WebGL2 | Resolves inside the post chain. Static surfaces reproject through depth; moving retained meshes and skinned meshes draw motion vectors (skinned ones need 528 vertex uniform vectors, which most desktop GPUs have). Pixels near an ocean or pool surface keep less history. It has no particle mask and turns itself off over composited water. |

Temporal history is owned by the anti-aliasing pass. Later effects such as
bloom, colour grading and tone mapping read the resolved image but write to
their own alternating intermediate targets; they never write into the
history texture itself. WebGL2 accumulates effects placed before `taa`.
WebGPU does so for `ssao`, `gtao` and `ssr` when they come first in the list,
and resolves temporal AA before all other effects wherever `taa` appears.
Start the list with ambient occlusion and reflections, then `taa`, so that the
history smooths their noise. An effect listed on both sides of `taa` draws after
the resolve both times. In a scene with haze, volumetric fog or god rays,
WebGPU still draws them after the resolve. Place bloom, colour grading and tone
mapping after `taa` for consistent results across backends.

Temporal upsampling only switches on when the post pipeline actually runs
below canvas resolution, which the `MaxPixels` cap decides, and every
effect in the chain must be upsampling-eligible. A standalone sharpening
pass is not eligible, so adding `scene.Sharpen` to this chain turns
temporal upsampling off (the scene still renders at the capped resolution
and `taa` behaves as plain temporal anti-aliasing). The compute TAAU path
is different: its own RCAS sharpening is built in and writes a separate
output texture, so it needs no `Sharpen` effect — leave that effect out of
a TAAU chain.

```go
PostFX: scene.PostFX{
    MaxPixels: scene.PostFXMaxPixels720p, // below this cap nothing upscales; above it, TAA reconstructs to canvas size
    Effects: []scene.PostEffect{
        scene.TAA{Upscale: true, HistoryWeight: 0.9},
        scene.Bloom{Strength: 0.5},
        scene.ColorGrade{Exposure: 1.05},
        scene.Tonemap{Mode: scene.TonemapACES},
    },
},
```

A still scene keeps drawing for 40 frames after each change, about two thirds of
a second at 60 frames per second, because TAA needs several shifted frames for
its picture. The last 32 count equally, so the picture is smooth and ends the
same every time. A slow device draws fewer: it stops at the first multiple of 8
frames after two seconds, and after four seconds in any case. Then the scene stops
drawing until the next change. With `Upscale` and TAAU the scene draws the same
frames, but keeps the usual blend.

`Environment.TAAU` is the compute upscaler (WebGPU only). `RenderScale` runs
from 0.5 to 1, and zero means 1, which anti-aliases without upscaling. It needs a
perspective camera; an orthographic scene draws at full size without it and the
browser console says so.
`ReactiveMask` also keeps less history where alpha-blended and additive meshes
are drawn. `HistoryWeight` (default 0.92) and `Sharpness` (default 0.6) take
`scene.Zero` to ask for none.

History resets when the camera cuts (a jump of more than 2 world units or a
turn of more than 60 degrees in one frame), when the field of view changes,
when the render size changes, or after a gap of more than 250 ms. Slow
movement and small turns keep accumulating. What counts as a chain change
depends on the backend: WebGPU's `taa` fingerprints the whole effect
chain, WebGL2 fingerprints the effects up to and including `taa`, and the
compute TAAU path has no post-chain fingerprint at all — changing bloom or
grading after it does not reset its history, because it never reads post
output. The frame statistics report the reset count and the reason for
the most recent reset (`taaResets` and `taaResetReason` in both renderers'
diagnostics), for example `projection-change` after a sudden field-of-view
change and `camera-cut` after a teleport. Without WebGPU's render graph,
WebGL2 enforces the same ownership by excluding the history targets from
its ordinary post targets.

For imported WebGPU targets, the graph checks declared usage flags and
any flags exposed by the bound texture. Omitted flags are unknown. When a
graph protects read-only history, supply the parent textures for the
history and output views so the graph can reject two views of the same
texture. The renderer reports validation errors before drawing the chain.

WebGPU uses a five-sample Catmull–Rom filter for reprojected history. It
preserves more fine detail through repeated sub-pixel shifts. The resolve
bounds history with the current frame's neighborhood to limit ringing.
It also compares the reprojected surface with the previous frame's depth.
`TAA.DepthThreshold` sets the tolerance in relative view-space depth and
defaults to `0.01` (1%). A newly revealed pixel uses the current frame when
the depths disagree. Moving meshes supply their previous depth with their
motion vectors. WebGPU alternates between two scene depth attachments so
the resolve can sample the previous frame's depth directly.
When depth rejection would drop history on a moving edge, the resolve
checks the eight neighboring pixels for a visible mover at the same depth.
It reprojects that velocity and uses a depth-matched history texel at half
the usual history weight. The search happens inside the resolve pass.
Reactive water and particle pixels use bilinear history and a lower weight.

The WebGPU resolve carries confidence alongside each color history buffer.
At native resolution it uses one byte per pixel. A depth-consistent pixel whose history fits the
current neighborhood gains confidence over four frames. Established moving
edges can then keep more history through subpixel brightness changes.
Borrowed motion reduces confidence, and a rejected history sample starts at
zero. Large shading changes and reactive pixels clear confidence as well.
The resolve writes color and confidence together, preserving scene alpha.

### Temporal upsampling

Set `TAA.Upscale` and cap `PostFX.MaxPixels` to render below the canvas
resolution. The canvas keeps its authored size. This example shades a
1920×1080 perspective scene at 1280×720 on WebGPU.

```go
PostFX: scene.PostFX{
    MaxPixels: scene.PostFXMaxPixels720p,
    Effects: []scene.PostEffect{
        scene.Tonemap{Mode: scene.TonemapACES},
        scene.TAA{Upscale: true},
    },
},
```

Scene depth and velocity stay at render resolution. The resolve reconstructs
HDR color and confidence on the canvas grid, using a longer jitter sequence
to cover more subpixel positions. A reset seeds history with spatial
reconstruction. Auto exposure and the color post effects work on the
reconstructed image.

With a stationary camera, the upsampler accumulates coverage across jitter
phases at depth edges. A phase can miss a thin wire that the previous phase
saw. The resolve blends the footprint's two sides when it has no nearby motion
or reactive samples, and reuses history while a depth layer still matches. Two
bits in the confidence channel let missing coverage survive for up to
three frames. [Thin geometry and temporal accumulation](https://dev.epicgames.com/documentation/en-us/unreal-engine/thin-geometry-detection-with-temporal-super-resolution).

During a slow camera move over static geometry, the resolve projects the
foreground and background separately into the previous view. It moves history
with the foreground and checks depth at the background's own projected position.
A compact filter and lower history weight limit how far a wire's color spreads
as the camera moves.

When a raster sample shows a thin foreground feature bordered by background on
both sides, the upsampler stores its depth and subpixel position in the other
three bytes of its confidence texture. If the next jitter phase misses the
feature, the resolve projects that stored position into the current view and
fades its coverage over at most two missed frames. A sample that lands on the
predicted feature and sees background retires the lock, as does a nearer
occluder. Faster motion, large parallax, moving objects, and reactive pixels
follow the regular history checks. The two upscaling history slots use about
12 MiB of additional texture storage at 1920×1080. [Temporal antialiasing survey](https://research.nvidia.com/labs/rtr/publication/yang2020survey/).

The upsampler supports perspective WebGPU with bloom, tone mapping, color
grading, vignette, FXAA, and SMAA. A chain with depth-dependent or custom post
effects uses the render-resolution TAA path so those inputs stay aligned.
Add `taa-upscale=720p` to the 1080p daylight gallery benchmark to try it.

Open the daylight gallery benchmark with `workload=daylight-interior`,
`backend=webgpu`, `resolution=1080p`, `lights=stress`, and `taa-motion=on`.
Thin moving exhibit parts cross the fossil and walls during the camera move.

Render-resolution TAA uses FXAA on the first frame after a reset. History
resets on an input or output resize, a projection change, a camera cut (more
than 2 units or 60 degrees in one frame), a post-effect change, and a gap
over 250 ms.

### Measure temporal image quality on WebGPU

The museum reference harness compares native 1080p TAA and 720p temporal
upsampling with a supersampled 1080p image at the same camera and animation
time. The stress scene keeps the 12-second desert-to-museum move, then cuts
between views of thin wires, a skinned exhibit, and wind-driven cutout foliage.
It uses the same 174 lights throughout. Add `taa-reference=stress` to the
1080p benchmark URL to play the longer take interactively.

Add `taa-pan=on` to continue the final held shot into a three-second lateral
camera move. Pass `-pan` to every capture and timing command to include that
shot in a matched 21-second take. The original three hard cuts come before the
pan.

Serve the GoSX docs app from the build you want to measure. Run these commands
from the repository root with hardware WebGPU Chrome, Go, and Python with NumPy.
Set `CHROME_WS_URL` to use an existing Chrome DevTools endpoint. Use a new
capture directory for each mode.

```sh
bench_url=http://127.0.0.1:8080/demos/scene3d-bench
take=dist/temporal-check
mkdir -p "$take/timings"
for mode in reference native upscale; do
  go run ./scripts/scene3d-temporal-reference \
    -url "$bench_url" -mode "$mode" -out "$take/$mode"
done
for mode in native upscale; do
  go run ./scripts/scene3d-temporal-reference \
    -url "$bench_url" -mode "$mode" -timing -out "$take/timings/$mode-1.json"
done
python3 scripts/scene3d-temporal-reference/metrics.py \
  --reference "$take/reference" --native "$take/native" --upscale "$take/upscale" \
  --timings "$take/timings" --out "$take/measurements.json"
```

To compare renderer versions, capture each build with the same `-mode`. Give
the scorer their directories with `--before` and `--after` and name the timing
files `before-1.json`, `after-1.json`, and so on.

The quality capture steps at 60 Hz and fixes exposure across modes. The default
reference renders at 7680×4320 with TAA disabled and averages 16 spatial samples
per 1080p pixel in display-linear light after tone mapping. Use `-scale 2` for
a 3840×2160 reference with four samples per pixel on GPUs with smaller limits.
Keep the same reference scale when comparing measurements across builds. The
reference measures the output of this renderer, including resolution-dependent
effects such as bloom. The harness reads color and depth through WebGPU.
[WGSL texture reads](https://www.w3.org/TR/WGSL/#textureload-builtin).

The candidate takes finish before the harness compresses or transfers their
readbacks. This keeps the temporal history warm between cuts. A take with an
unexpected reset fails before comparison.

The comparison JSON gives error in 8-bit display luma levels and reports the
number of samples for each temporal measurement.

- **Edge shimmer** measures the RMS change in error between adjacent frames
  on reference edges. The calculation subtracts the reference's own frame-to-frame
  change. The fixed shots skip their first 16 frames in this score.
- **Ghosting** measures the share of the old foreground luma at pixels with
  increased eye-space depth and a visible luma change. It reports the first
  newly revealed frame and four frames later when the surface stays visible.
  Spatial reconstruction error can also contribute to this score.
  During the pan, reference depth maps the revealed surface into the earlier
  and later camera poses before the score looks up their pixels.
- **Hard cuts** report the actual TAA history state before, on, and after each
  cut, plus the image error and its alignment with the old shot's luma for the
  first 16 frames.
- **Frame times** come from separate real-time replays with auto exposure on.
  Record several pairs in alternating order. The JSON reports the median of
  each run's p50 and p95. Use `-timing -resolve` in separate runs with
  `native-probe.json` and `upscale-probe.json` filenames to time the resolve
  pass. GPU timings need Chrome with WebGPU timestamp queries enabled.
  The 21-second take also reports GPU frame and resolve timings for the pan.

Use `-movie` on a quality capture to save the stress shots, including the pan
when enabled, on Chrome with H.264 WebCodecs encoding. Add `--stills` to the Python command
to export matched 1920×1080 RGBA stills. Use `-preview` for a quick repeat of
the inspection stills.

## Reference-render gates on a real GPU

A change to the renderer is kept only if a measurement on a real GPU says it is
good. `internal/scene3dgate` measures a candidate render against a reference
render of the same scene, camera and size, and prints a table of gates.

For a candidate and a reference, `scene3dgate.Compare` returns:

- pooled PSNR (RGB, in dB; `+Inf` when the images are identical) and mean SSIM
  (luma, 8 by 8 windows);
- interior cracks: pixels where the reference covers the scene, at least 2
  pixels inside its silhouette edge, and the candidate shows the background.
  The edge margin keeps anti-aliasing out of the count.

`scene3dgate.Shimmer` returns the RMS luma change, in 8-bit levels, between
consecutive frames of a still camera. The page probe `scene3dgate.ProbeScript`
records, without changing what the page draws:

- WebGPU validation errors, from an `uncapturederror` listener on every device,
  the result of every `popErrorScope` the page makes, and its own error scope
  around `queue.submit` and each `create*` call;
- lost devices;
- frame time: the GPU frame time that the runtime reads from timestamp queries
  when the device has `timestamp-query`, else the CPU frame interval.

The probe adds error scopes of its own, so an error it catches does not reach
the page's error handling. Install it in tests only. A static scene redraws
only when something changes, so measure frame time on an animated run of the
scene.

`scene3dgate.Evaluate(report, thresholds)` builds the gate table and
`Table.Print` writes it:

```text
metric                    threshold      measured    result
psnr                      >= 60 dB       23.13 dB    FAIL
interior_cracks           <= 0 px        3192 px     FAIL
gpu_frame_p95             <= 100 ms      0.01254 ms  PASS
webgpu_validation_errors  <= 0           0           PASS
gates: FAIL (psnr, interior_cracks)
```

`TestScene3DReferenceGate` in `e2e/scene3d_reference_gate_e2e_test.go` shows the
use. It renders four lit boxes three times. The same scene again must match the
reference exactly with no cracks and no errors. The same scene with one box
dropped must fail the crack gate. A second test injects two WebGPU errors and
checks that the probe counts them. Run them with a Chrome that has a
real GPU:

```sh
GOWORK=off go test -tags e2e -timeout 20m -run 'TestScene3DReferenceGate|TestScene3DGateProbe' ./e2e/
```

Without a GPU browser the tests skip. A mock device is not evidence.

### Stay inside the WebGPU core limits

A device that asks for nothing extra has at most 8 storage buffers and 4 storage
textures per shader stage, and no optional features. `go test
./internal/webgpulimits` (part of `make test-js`) reads the runtime TypeScript
and WGSL sources and fails when:

- a WGSL entry point sees more than 8 storage buffers or 4 storage textures.
  A module with one stage kind counts every storage binding it declares. A
  module that mixes vertex and fragment entries counts what each entry reaches;
- a `createBindGroupLayout` literal gives one stage more than 8 storage buffers
  or 4 storage textures;
- a shader writes a nonzero first instance into indirect draw arguments, or a
  file draws from such arguments, and the file never ends the path when the
  `indirect-first-instance` feature is missing;
- a file uses `primitive_index`, an `enable` directive (`f16`, `subgroups`,
  `clip_distances`, `dual_source_blending`) or a timestamp query set without a
  `features.has` check.

When one file declares a shader that other files use, the check may sit in
those files instead, but then every one of them needs it.

The lint reads source text. It resolves string constants, array joins, template
strings and calls to named functions, and drops what it cannot resolve. A
violation it reports is real; a clean run does not prove a layout built by a
loop or helper is within limits. Check those on a device.

Known violations sit on a dated allowlist in
`internal/webgpulimits/allowlist.go`, each with its reason. The list can only
shrink: a new finding fails the test, an entry whose violation is gone fails the
test until you delete it, and a ceiling fails the test if the list grows. Fix
the code rather than adding an entry.

## Auto exposure

Set `Environment.AutoExposure` to adapt exposure to how bright the view is, the
way an eye adjusts when it walks from daylight into a cave.

```go
Environment: scene.Environment{
    AutoExposure: &scene.AutoExposure{
        MinExposure: 0.25, MaxExposure: 6, // bounds of the adapted multiplier
        Key:         0.18,                 // target average luminance (middle grey)
        SpeedUp:     3, SpeedDown: 1,      // adaptation rates per second
        Compensation: 0.5,                 // exposure stops added on top
    },
},
```

Zero fields use the defaults shown in the comments of `scene.AutoExposure`. A
camera jump of more than 2 units adapts at once instead of fading. The scene
must render through the post chain, so include at least one post effect such
as tone mapping.

### One color contract

Every surface writes linear light into the HDR scene target. Auto exposure
multiplies that target by the adapted value, tone mapping then applies the
authored `Exposure` and the curve, and the display transfer runs once at the
end. WebGPU measures with a compute pass and WebGL2 with a mip-chain reduction;
neither reads the value back to the CPU, so adaptation never stalls a frame.
WebGL2 needs float render targets (`EXT_color_buffer_float`); without them the
scene keeps its authored exposure.

## Depth of field

Add a `DOF` post effect to blur what sits in front of or behind a focus
distance, the way a camera lens does:

```go
props.PostFX = scene.PostFX{Effects: []scene.PostEffect{
    scene.DOF{FocusDistance: 6, Aperture: 0.05, MaxBlur: 12},
}}
```

| Field | Meaning |
|---|---|
| `FocusDistance` | Distance from the camera, in metres, that stays sharp (default 8). |
| `Aperture` | How fast blur grows away from the focus distance (default 0.04). |
| `MaxBlur` | Largest blur radius in pixels (default 8, at most 64). |

Each pixel's blur radius is `|depth - FocusDistance| * Aperture * MaxBlur`,
capped at `MaxBlur`, where depth is the distance from the camera. Both
backends gather 48 samples on a spiral out to that radius and keep a sample
only where its own blur reaches back to the pixel. A sharp subject therefore
keeps a hard edge against a blurred background, and the blurred background
does not smear onto it. WebGL2 and WebGPU run the same gather, so one setting
looks the same on both.
