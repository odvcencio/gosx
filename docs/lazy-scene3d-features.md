# GoSX v0.62+ Capabilities Developer Guide

This guide documents the GoSX v0.62+ (`0.x` pre-v1) APIs across ahead-of-time (AOT) islands, streaming SSR, typed RPC, Scene3D v2 surfaces and content-gated WebGPU rendering, 64-bit world streaming, deterministic physics/motion/navigation, zero-allocation Worklet HRTF audio, two-way motion studio diagnostics, N-player rollback, and edge deployment.

Live runnable proofs for the stack are served in `examples/gosx-docs/app/demos/showcase/` under `/demos/showcase` (`/demos/showcase/archipelago`, `/demos/showcase/configurator`, `/demos/showcase/arena`, `/demos/showcase/studio`).

---

## 1. Sub-5 KiB AOT Islands (`island/aot`, `ir`)

Components marked with `//gosx:island` that stay within the `aot.ScalarDOMV1` profile compile into standalone or page-linked WebAssembly modules with zero `core.wasm` runtime dependency.

- **Eligibility & Limits (`island/aot`)**:
  - `aot.Classify(unit, aot.ScalarDOMV1)` validates bounds against `aot.ProfileLimits()` (`256` nodes, `1024` expressions, `32` handlers, `16` signals, `16` inputs, `196,608` bytes linear memory).
  - `aot.Link(units)` produces an `aot.Artifact` checked against `aot.ProgramRawLimit` (16 KiB) and `aot.ProgramBrotliLimit` (4 KiB) for standalone components, or `aot.PageRawLimit` (64 KiB) / `aot.PageBrotliLimit` (16 KiB) for multi-island pages.
  - Components outside the scalar profile (such as `int64` arithmetic or collection iteration) remain on the shared island VM automatically.
- **Strict Component Rules in `.gsx`**:
  - Declare the component's props struct inside the `.gsx` file beside the `//gosx:island` component so `ir.LowerIslandAOT` and the file-route renderer share the exact schema, and pass a typed struct spread (`<MyIsland {...data.props} />`) from `page.server.go`.

```go
// In page.gsx:
type SlotControlProps struct {
	InitialSlot int32
}

//gosx:island
component SlotControl(props: SlotControlProps) {
	slot := signal.New(props.InitialSlot)
	advance := func() { slot.Set((slot.Get() + 1) % 3) }
	return <button type="button" onClick={advance}>{slot.Get()}</button>
}
```

---

## 2. Streaming SSR, Typed RPC & GSXR Binary Signal Bus (`server`, `action`, `query`, `client/bridge`)

- **Non-Blocking Shell Streaming (`server`)**:
  - Set `StreamShell: true` on `server.HTMLResponse` with `Head`, `Shell`, and `BodyFunc` (`server.StreamShell(w, res)`) to flush `<head>` and initial body markup immediately before slow data loaders or deferred `ctx.Defer` / `ctx.Suspense` fragments resolve.
- **Typed Action & Query RPC (`action`, `query`)**:
  - `action.Typed[In, Out]` provides reflection-free typed RPC endpoints configured via `WithTypedTags`, `WithTypedInvalidator`, `WithTypedValidator`, `WithTypedFormDecoder`, and `WithTypedMaxBodyBytes`.
- **Zero-JSON GSXR Binary Signal Bus (`client/bridge`)**:
  - `bridge.NewSignalTable()` maps string signal names (`$hud.score`, `$gpu.camera`) to compact `uint32` IDs.
  - Fixed-stride `GSXR` v1 ring slots (`GSXRRingVersion = 1`, `GSXRSignalRingRecordBytes = 80`, `GSXRMagic`) support lock-free `SharedArrayBuffer` / worker ring updates; `GSXRFrameVersion = 2` encodes variable-length batch frames targeting DOM (`GSXRTargetDOM`), GPU (`GSXRTargetGPU`), or both (`GSXRTargetAll`).
  - Send a frame from a hub with `h.BroadcastBinary(frame)` or `h.SendBinary(clientID, frame)`, where `frame` comes from `bridge.EncodeGSXRFrame` (the hub's `Broadcast` for JSON stays as it is). The browser runtime recognizes the leading `GSXR` bytes on a hub WebSocket frame and hands the frame to the Go runtime (`__gosx_apply_gsxr_frame`), so islands that read the signals re-render; DOM subscribers and `__gosx.gsxr.bindGPUSink` sinks hear each update once. A binary frame that does not start with `GSXR` is still ignored.

---

## 3. Interactive `HTMLSurface` v2 & `@scene3d` v2 (`scene`, `css`)

- **`scene.HTMLSurface` v2 (`scene/html_surface.go`)**:
  - Enable raycast pointer/hover/click/wheel routing onto 3D-mounted HTML panels with `Interactive: true` and `WheelScroll: true`.
  - Select rendering via `RenderMode`:
    - `scene.HTMLSurfaceRenderSVGForeignObject` (`"svg-foreignobject"`, default for rich markup, staged safely via `HTMLSurfaceUploadCanvas2D` before `GPUQueue.copyExternalImageToTexture`).
    - `scene.HTMLSurfaceRenderGPUTextQuad` (`"gpu-text-quad"`, backed by `scene.HTMLTextQuad` and `scene.BuildHTMLSurfaceTextQuad`).
  - Inspect upload safety and world-space intersection in pure Go with `scene.PlanHTMLSurfaceUpload`, `scene.BuildHTMLSurfaceQuad`, `scene.RaycastHTMLSurface`, and `scene.RouteHTMLSurfacePointer`.
- **`@scene3d` v2 Stylesheets (`css/scene3d.go`)**:
  - `css.ExtractScene3DStyles` strips `@scene3d { ... }` blocks from browser CSS at build/render time and lowers root/node declarations onto `Scene3D` props (`camera-z`, `environment-ambient-intensity`, `scene-filter`, `postfx-bloom-intensity`, etc.).
  - `css.ExtractScene3DUniformBindings` extracts v2 reactive bindings including `:hover` state rules, `@media (...)` queries, `sun-color`, `environment-exposure`, `shader-uniform-<name>`, and `--scene-*` scroll/custom properties.

```css
@scene3d {
  Scene3D.showcase-configurator {
    camera-z: 4.35;
    environment-ambient-intensity: 0.37;
    environment-exposure: 1.08;
    sun-color: #fff5e6;
    shader-uniform-pulse: 0.5;
  }
  Scene3D.showcase-configurator:hover {
    camera-z: 3.9;
    shader-uniform-pulse: 0.9;
  }
}
```

---

## 4. Selena ABI v3, Shader Manifest, Elio Compute Bus & Synth (`scene`, `assetpipe`, `render/compute/bus`, `field`)

- **Selena ABI v3 & Specialization Constants (`scene/selena_compile.go`, `scene/shadergraph`)**:
  - `scene.CompileSelenaSurfaceV3` and `scene.ApplySelenaSurfaceV3` upgrade surface-kind Selena materials to `shadergraph.SurfaceABIv3` (`"selena.surface.v3"`), emitting WGSL `override` constant metadata (`shadergraph.OverrideSpec`, `BoolOverride`, `F32Override`, `U32Override`) mapped to `GPUProgrammableStage.constants` and structured composition markers.
  - `assetpipe.ShaderManifest` (`ShaderManifestSchemaVersion = 1`) records deterministic variant keys, target hashes, and priority-sorted `ShaderPrewarmSpec` entries for startup pipeline warming.
  - In dev mode (`dev/selena.go`, `dev/elio.go`), `.sel` and `.elio` edits hot-swap shaders and compute kernels in place over SSE while preserving live uniform values.
- **Typed Compute Bus & 3D Voxel Field Bridge (`render/compute/bus`, `field`)**:
  - `bus.GraphBus` schedules typed `BufferHandle`, `Texture3DHandle`, `PingPongPair`, and `IndirectDispatchDesc` passes with RAW/WAR barrier hints and Metal command-buffer chunking (`DefaultMaxPassesPerCommandBuffer = 48`).
  - `field/gpu_wire.go` (`PackTexture3DData`, `NewSteeringBridge`) aligns `texture_3d` voxel uploads to 256-byte WebGPU row pitch with zero CPU readback for crowd/foliage steering.
- **Procedural `.elio` Material & Terrain Synth (`assetpipe/synth`)**:
  - `synth.Compile(&recipe)` and `synth.EncodeBinary(&recipe)` compile compact (< 2 KiB `"ELSY"` v1) DAG recipes (`OpPerlin`, `OpFBM`, `OpVoronoi`, `OpWarp`, `OpBlend`, `OpColorRamp`, `OpLevels`, `OpTerrainSplat`) with automatic height-derived normal, roughness, and AO channels (`OpNormalFromHeight`, `OpRoughnessFromHeight`, `OpAOFromHeight`).
  - The browser builds the textures on WebGPU and WebGL2 from the recipes in `scene.ElioSynthConfig.Recipes`, and a material takes them by name:

    ```go
    stone := scene.SynthTexture(recipe.Name) // "elio-synth://<name>"
    props := scene.Props{
        Environment: scene.Environment{ElioSynth: &scene.ElioSynthConfig{
            Enabled: true, NormalMap: true, ORMMap: true, GenerateMips: true,
            Recipes: []any{recipe},
        }},
        Graph: scene.NewGraph(scene.Mesh{
            Geometry: scene.BoxGeometry{Width: 2, Height: 2, Depth: 2},
            Material: scene.StandardMaterial{Roughness: 1, Texture: stone},
        }),
    }
    ```

    `NormalMap` and `ORMMap` fill the other map slots of a material whose `Texture` names a recipe. `Resolution` (default 512) applies to recipes without one, and `Format` is `rgba8unorm` or `rgba16float`. A texture that names a recipe stays empty, and the server logs it, unless `ElioSynth` is enabled.

---

### Elio VFX particle fountain

`scene.ElioVFXConfig` adds particles that are simulated on the GPU. It needs compute shaders, so it draws on WebGPU only. A scene that turns it on reports `elio-vfx` under `backendCaps.degraded.webgl`.

```go
floor := 0.0
props := scene.Props{Environment: scene.Environment{ElioVFX: &scene.ElioVFXConfig{
    Enabled:        true,
    Position:       scene.Vec3(0, 2, 0),
    Rate:           800, // particles each second
    Color:          "orange",
    Floor:          &floor,
    DepthCollision: true, // bounce off what the camera sees
    RibbonTrails:   true,
    XPBDCloth:      true,
    Cloth:          scene.ElioCloth{Position: scene.Vec3(2, 3, 0)},
}}}
```

Each part is off until its field turns it on. The Go comments on `ElioVFXConfig` give every default and limit.

## 5. Content-Gated Rendering: VisBuffer, VSM, TAAU, Hair/SSS, GI & Path Tracer (`scene`, `island`, `assetpipe/meshlet`)

The runtime requests each optional WebGPU feature when the scene uses it.

| Feature key | Go config type (`scene`) | Lazy chunk attribute (`island`) |
| --- | --- | --- |
| `visbuffer` | `scene.VisBufferConfig` | `data-gosx-scene3d-visbuffer-url` |
| `vsm` | `scene.VSMConfig` | `data-gosx-scene3d-vsm-url` |
| `taau` | `scene.TAAUConfig` | `data-gosx-scene3d-taau-url` |
| `hair-sss` | `scene.HairSSSConfig` | `data-gosx-scene3d-hair-sss-url` |
| `gi` | `scene.GIConfig` | `data-gosx-scene3d-gi-url` (+ `gpu-bvh`) |
| `pathtracer` | `scene.PathTracerConfig` | `data-gosx-scene3d-pathtracer-url` (+ `gpu-bvh`) |
| `neural-ml` | `StandardMaterial.NeuralBRDF`, `Sky.NeuralIBL`, `PathTracerConfig.DenoiseModel`, `SplatRelightConfig.Model` | `data-gosx-scene3d-neural-ml-url` |
| `elio-vfx` | `scene.ElioVFXConfig` | `data-gosx-scene3d-elio-vfx-url` |
| `elio-synth` | `scene.ElioSynthConfig` | `data-gosx-scene3d-elio-synth-url` |
| `scene3d-splat` | `[]scene.SplatIR` (`Props.Splats`) | `data-gosx-scene3d-splat-url` (`bootstrap-feature-scene3d-splat.js`) |

- **Detection & Resolution**: `scene.DetectLazyFeatures(propsJSON)` and `scene.ParseLazyFeatures(propsJSON)` scan `Scene3D` props; `island.Renderer.ResolveLazyChunks` emits `<key>-url` and `<key>-integrity` attributes only for enabled keys (plus `data-gosx-scene3d-gpu-bvh-url` when `gi` or `pathtracer` is active).
- **Chunks switched on later**: a page lists the addresses of the chunks its scene uses when it is served. Its scene script also names `scene3d-chunks.<hash>.json`, an index of every chunk, which the browser fetches once if a command, island, Go program or hub switches on a setting that needs another chunk. `gosx build` and the static export write the index beside the chunks. A program that serves the runtime files itself, instead of through `server.App`, can serve the index with `island.SceneChunkIndexFile(name)`; if it does not, the browser takes each chunk under its source name, such as `bootstrap-feature-scene3d-controls.js`, from the folder of the scene script.
- **Content-Security-Policy**: GoSX sends no `connect-src` limit by default; if your policy sets `connect-src` (or only `default-src`), allow the origin that serves the runtime assets, or later settings cannot load their chunks.
- **Geometry & Acceleration Baking**: `assetpipe/meshlet` (`Build`, `BuildDAG`, `SelectDAGCut`) builds deterministic 64-vertex / 124-triangle meshlets and QEM LOD DAGs; `scene/gpu_bvh_pack.go` builds 16-byte-aligned `"GBVH"` v1 SAH BVH packs.

### Use a trained lighting model

Give each effect a URL for a model trained for that effect. The WebGPU
runtime loads the shared evaluator on demand. These examples use the
models served by the GoSX docs app. Copy the models you use into your own
public directory and point the fields at those URLs.

```go
const models = "/models/scene3d-ml/"
fabric := scene.StandardMaterial{
    Color:      "#824343",
    Roughness:  0.65,
    NeuralBRDF: models + "scene3d-brdf-velvet-q8.mll",
}
sky := &scene.Sky{
    Mode:         "physical",
    SunDirection: scene.SunDirectionFromAngles(38, 20),
    NeuralIBL:    models + "scene3d-sky-ibl-q8.mll",
}
```

A neural BRDF changes the material's reflectance. Each renderer shares
one lookup table per model URL. Set `Environment.Sky` to `sky` to light
the scene with the sky model. Moving the camera reuses the irradiance and
radiance cubes. Changing the sun direction or cloud coverage updates them.
An explicit baked `Environment.IBL` takes precedence. WebGL2 keeps the
standard material and physical background.

For a path-traced scene, enable denoising on the tracer. For a Gaussian
splat, attach the relighting model to its own asset.

```go
tracer := &scene.PathTracerConfig{
    Enabled:       true,
    NeuralDenoise: true,
    DenoiseModel:  models + "scene3d-neural-denoise-q8.mll",
}
cloud := scene.SplatIR{
    ID: "scan", Src: "/scans/room.ply",
    Relight: &scene.SplatRelightConfig{
        Model: models + "scene3d-splat-relight-q8.mll",
    },
}
```

Use `tracer` as `scene.Props.PathTracer` and put `cloud` in
`scene.Props.Splats` in their respective scenes. The loader checks the
model type and layer sizes and rejects models larger than 1 MiB. The
relighting pass writes a separate color buffer so deformation can keep
reading the original cloud.

### Global illumination and path tracing

Both trace the scene that the rasterizer draws: every mesh, instance and area
light where it is this frame, skinned meshes in their pose, the lights, sun,
ambient and hemisphere colours, sky, environment map and material colours. Both
need WebGPU. WebGL2 draws the rasterized scene, and the scene's `backendCaps`
list `global-illumination`, `path-tracing` or `gpu-bvh` as degraded. Both use
the first 64 lights that have a place or a direction; the browser console says
how many more a scene has.

```go
props := scene.Props{
    GI:     &scene.GIConfig{Enabled: true, Mode: scene.GIModeDDGI},
    GPUBVH: &scene.GPUBVHConfig{Enabled: true, MaxTriangles: 200000, RefitDynamic: true},
}
reference := &scene.PathTracerConfig{Enabled: true, MaxFrames: 512}
```

`GIConfig` adds bounced light to the rasterized picture. Its modes are
`GIModeHybrid` (the default), `GIModeDDGI` and `GIModeRadianceCascades`. The
probe grid is centred on the world origin, so put the lit part of a scene there
or raise `ProbeSpacing`. A ray that leaves the scene adds nothing: the
rasterizer already lights surfaces from the sky.

`PathTracerConfig` draws the whole picture. It starts again when the camera,
meshes or lights change, and stops after `MaxFrames` samples per pixel (0 means
64, a negative value never stops). `ReSTIRDI`, `ReSTIRGI` and `SVGF` are off
unless set: they make an interactive picture less noisy. Leave them off for a
reference picture.

`GPUBVHConfig` shares one triangle tree between them; on its own it builds
nothing. The tracers do not use texture maps, opacity or fog. Lines, points,
sprites and splats stay visible beside the meshes of a path-traced scene; in
front of a mesh, the traced picture covers them.

### Stream a meshlet hierarchy

Build a hierarchy from a triangle mesh with world-space vertices.
`mesh.Materials` holds the number of a material for each triangle, and
`VisBufferConfig.Materials` lists the materials.

```go
func bakeMeshlets(w io.Writer, mesh meshlet.Mesh) error {
    dag, err := meshlet.BuildDAG(mesh, meshlet.DAGOptions{})
    if err != nil {
        return err
    }
    return meshlet.WriteHierarchy(w, dag)
}
```

Serve the resulting binary from the scene's origin. Set `scene.Props.VisBuffer`
to `&scene.VisBufferConfig{Enabled: true, DAGURL: "/meshes/hall.gsd"}`. The GPU
picks the detail of each part of the mesh, so that no surface is more than
`LODErrorPixels` from the original, one pixel by default. The mesh appears whole
but coarse after the first 100 KB or so of geometry, and sharpens while more of
the file loads. Of a big file, only the parts that the picture needs are loaded,
if the server answers range requests. `CacheBytes` limits the graphics memory
for them. If the mesh has UVs, it shows the color, normal, roughness, metalness,
occlusion and glow maps of its materials. See
[large-asset streaming](scene3d-streaming.md). Keep ordinary geometry for
devices that use forward rendering.

`Placements` draws copies of the mesh. Thousands cost two draw calls, and the
work follows what is on screen. A picture that needs more pieces than the GPU's
lists hold gets coarser until they fit. An empty list draws nothing; without a
list, the mesh is drawn once in world space:

```go
var rocks scene.VisBufferPlacements
for i := range 10_000 {
    rocks = append(rocks, scene.VisBufferPlacement{
        Position: scene.Vec3(float64(i%100)*3, 0, float64(i/100)*3),
        Rotation: scene.Euler{Y: float64(i)},
    })
}
props.VisBuffer = &scene.VisBufferConfig{Enabled: true, DAGURL: "/meshes/rock.gsd", Placements: &rocks}
```

`CastShadow` draws the asset and its copies into the shadow maps of the scene's
directional and spot lights, with no more detail than the texels of each map can
show. `ReceiveShadow` lets shadows fall on them. Both are off by default, as for
a mesh. Virtual shadow maps hold these copies too, but not the shadow atlas.

### Virtual shadow maps

`Environment.VSM` replaces the shadow maps of up to four casting directional
and spot lights with pages drawn where the camera looks. Forward drawing and
the visibility buffer both sample them. Point lights and WebGL2 keep their
ordinary maps.

| Field | Zero means | Effect |
| --- | --- | --- |
| `VirtualResolution` | the pages in the pool | side of each light's map in texels |
| `PageSize` | 128 | side of a page, a power of two from 32 to 1024 |
| `PhysicalPages` | a 4096 by 4096 pool | pages the pool holds |
| `StaticPageCache` | false: redraw every frame | keep pages while nothing in them changes, also as the camera moves |
| `ClipmapLevels` | one level | finer maps around the camera for directional lights |

A part of the scene for which the pool has no page is lit. Raise
`PhysicalPages` or lower `VirtualResolution` if distant shadows go missing.

For a large scene whose casters mostly stand still, set `StaticPageCache` and
several `ClipmapLevels`. Each level then moves with the camera in steps of a
page, and a frame draws only the pages that come into view and those that a
moving caster leaves or enters. Up to 256 instances of a mesh, or copies of a
meshlet asset, are followed one by one. When more of them move at once, all
count as moved. An `InstanceStreamQuantizedTRS` batch always counts as one.

All pages of a light are drawn again when it turns, and when the scene grows
out of what its map covers. Every page is drawn again in each frame while the
engine can't tell what a caster will look like: with morph targets on the GPU,
cloth and soft bodies, and with a Selena material that casts a shadow through
vertex code, a cutout or a whole shader of its own, also if the mesh stands
still. A mesh with other vertex code of its own does so only when it moves.

### Shadows, small triangles and radiance cascades

The visibility buffer receives the same shadows as forward drawing: the
cascaded shadow maps, or virtual shadow maps when `VSM` is on. It does not
apply image-based lighting, light probes, rect area lights or the shadows of
point and extra spot lights.

It draws static, opaque, back-face-culled meshes whose material uses only
color, emissive, roughness, metalness, IOR, clearcoat and unlit. The forward
pass draws everything else in the same picture: double-sided, mirrored, cut
away, overlay, skinned, morphing and dynamic meshes, and materials with any
other setting, such as a texture or a map. `MeshletMaxVertices` and
`MeshletMaxTriangles` (at most 64) size its meshlets. `TileClassify` shades in
screen tiles by material, for scenes with at most eight materials.

Its edges are antialiased like ordinary drawing: with `MSAASamples` or
`Antialias` giving four samples, the visibility targets have four samples too,
and each triangle in a pixel is shaded once. That costs about 64 more bytes of
GPU memory per pixel than one sample (about 130 MB at 1920x1080). The samples are
resolved before tone mapping, so an edge against a very bright background looks
harder than one against a darker background.

`SWRaster`, or `VisBufferConfig.HybridSW`, rasterizes meshlets whose triangles
are only a few pixels wide in a compute pass. `SWRaster` turns the visibility
buffer on. It uses 4 KiB of GPU memory per visible meshlet and 8 bytes per
sample, so 32 bytes per pixel with four samples. It covers samples by the
hardware's rules, so meshlets drawn by both meet without gaps; a meshlet more
than 90 pixels across stays in hardware. Every triangle stays in hardware on a
device with fewer than six storage buffers per shader stage, and in a picture
whose samples do not fit in one storage buffer: with four samples, above 8.4
million pixels at the usual limit of 128 MiB.

`RadianceCascades` adds screen-space bounce light from the bright parts of the
image to the scene color, with or without `GI`.

---

### Grass

`Environment.Foliage` draws a WebGPU grass field centred on the origin. With
`Terrain`, the field is centred on the terrain and is never larger than it. A
plain `Enabled` uses the defaults. To set the field, start from `NewFoliageField`:

```go
field := scene.NewFoliageField(
	scene.WithFoliageWind(0.35, 1.2),
	scene.WithFoliageColors("#143d0a", "#57951f"),
	scene.WithFoliageTrampleNodes("player"),
)
field.BladeCount = 200_000
props.Environment.Foliage = &scene.FoliageConfig{Enabled: true, Field: &field}
```

The grass is lit by the scene's ambient, hemisphere, directional, point and spot
lights, by its image-based light or environment map, and by fog. It receives the
directional shadow map. It follows terrain height. Named meshes and posed nodes
press it down as they move. Settings can change while the scene runs; a new
`BladeCount` rebuilds the field.

Limits: grass casts no shadows. It does not receive point or spot light shadows.
Rect-area lights do not reach it. Image-based light adds diffuse light only, with
no specular reflection. If the device's buffer limits cannot
hold `BladeCount`, the browser draws as many as fit and reports
`foliage-blade-count`.

### Studio lighting, mirrors and tone mapping

Three `scene.Environment` settings change how a scene looks. All three need the
WebGPU renderer. On the WebGL2 fallback the scene draws without them.

```go
scene.Environment{
	StudioIBL:       &scene.StudioIBLConfig{Enabled: true, Preset: "sunset"},
	PlanarReflector: &scene.PlanarReflectorConfig{Enabled: true, MirrorNode: "floor", Roughness: 0.2},
	Optics:          &scene.OpticsConfig{Enabled: true, ToneMapping: "agx"},
}
```

`StudioIBL` generates studio lights and uses them as the environment map of
every PBR material. Presets: `studio` (default), `sunset`, `dawn`, `midnight`,
`cyber-neon`, `gallery`, `product-softbox`, `showroom`, `dramatic-rim` and
`golden-hour`. The maps are generated once per preset. An authored environment
map (`IBL`, `EnvironmentMap` or a neural sky) wins: the studio is then ignored,
the console warns once, and the mount reports
`data-gosx-scene3d-studio-ibl="ignored-authored-environment"`. The maps light
the materials only; they are not drawn as a background. With `Probes`, the
studio lights everything outside the probe boxes, and its maps are generated at
the probes' size.

`PlanarReflector` renders the scene a second time from the mirrored camera and
draws it on one flat mesh.

| Field | Meaning | Default |
| --- | --- | --- |
| `MirrorNode` | ID of the flat mesh that reflects | the first plane mesh |
| `Reflectivity` | share of the reflection in the surface colour, 0 to 1 | 0.8 |
| `Roughness` | blur width, 0 (sharp) to 1 | 0 |
| `BlurPasses` | blur repeats, 1 to 4; needs `Roughness` above 0 | 1 |

Limits: one mirror, which must be flat. The reflection shows opaque meshes and
instances with built-in materials. It leaves out transparent objects, the sky,
clouds, custom-shader materials, particles, water and lines. It does not run
compute passes again, so GPU-culled objects outside the main view may be
missing from it. The second pass roughly doubles the draw calls for the objects
it shows. The mount reports `data-gosx-scene3d-planar-reflector` as `active`,
`no-mirror`, `mirror-not-flat`, `behind-mirror`, `mirror-edge-on`, `out-of-view`
or `pending`. No second pass runs while the mirror is outside the view.

`Optics` replaces the renderer's tone mapping with `agx` (default) or
`pbr-neutral`; the image is tone mapped once. Setting
`Environment.ToneMapping` to one of those two names turns it on as well, for
tone-mapping steps that ask for AgX or Neutral. An authored ACES or Filmic
`Tonemap` keeps its curve unless `Optics` is enabled. A flat background colour
shows as authored, and a transparent canvas stays transparent. It uses the
post-processing path, with the memory that costs. The constants are
`scene.OpticsAgX` and `scene.OpticsPBRNeutral`; any other name draws AgX and is
reported once in the console. `EDRHeadroom` sets how far highlights may pass
standard white when `Props.WebGPUToneMapping` is `"extended"` on a
high-dynamic-range screen (zero means 4).

### Selena particles, post chain and frame graph

These three settings work on WebGPU only. A page on the WebGL2 fallback shows the scene without them.

```go
props.Environment.SelenaEffect = &scene.SelenaEffectConfig{
	Enabled: true, ParticleCount: 1500,
	Center: &scene.Vector3{Y: 1.5}, Radius: 0.5, Color: "#40ff60",
}
props.Environment.SelenaPostChain = &scene.SelenaPostChainConfig{
	Enabled: true,
	Passes: []scene.SelenaPostPass{
		{Params: map[string]float64{"bloomStrength": 0.8, "vignetteStrength": 0}},
		{Params: map[string]float64{"exposure": 0.9, "bloomStrength": 0}},
	},
}
props.Environment.FrameGraph = &scene.FrameGraphConfig{Enabled: true}
```

**Particles.** They follow a curl-noise flow inside a sphere, glow additively (where many overlap, the sum turns white, as bright light does; use fewer or smaller particles to keep the colour), and are hidden by opaque objects in front of them. They draw after water and glass, and move once per frame, however many views the frame has. `Speed` scales the flow, up to 20; `0` holds them still. A live change to colour, centre, radius, size or speed applies to the running particles; a new `ParticleCount` restarts them. Limits: at most 262144 particles; they cast and receive no shadows; they add their light on top of transparent objects in front of them.

**Post chain.** The passes run in order on the finished linear HDR image, transparent objects included, before tone mapping and before any `PostFX`. The scene is tone mapped once. Every pass is the built-in cinematic pass, so a pass with no settings applies bloom, a colour fringe, a vignette and grain again. Bloom is a soft glow with a horizontal streak, taken from light above 1: the streak is a thin line beside a small highlight and soft light without hard edges beside a large one. `bloomStrength` scales both, and `0` draws neither. The colour fringe is zero at the centre of the picture and grows outwards: `chromaticAberration` is the shift in pixels at the left and right edges (the top and bottom of a tall picture). Use `PassCount` for passes with default settings, or `Passes` to set each one; at most 8. The passes of `PassCount` share the default `bloomStrength`, so that more of them do not mean more glow; a pass listed in `Passes` has the strength it asks for. To run your own Selena shader, use a `CustomPost` post effect.

**Frame graph.** It plans the post chain's textures and reuses the scene image as one of them: two or more passes then need one extra full-size texture instead of two, and an even number of passes needs no copy back. The picture is the same. It changes nothing without a post chain.

A chain with bloom also holds one set of small glow and streak textures, shared by its passes, with or without the frame graph: together less than half the size of one full-size texture.

## 6. 64-Bit Floating Origin, World Streaming, Physics, Motion & 3D NavMesh
## 6. 64-Bit Floating Origin, World Streaming, Physics, Motion & 3D NavMesh

- **64-Bit Floating Origin & World Streaming (`scene/world_stream.go`, `assetpipe/worldstream`, `assetpipe/hlod`, `assetpipe/impostor`)**:
  - `Environment.FloatingOrigin` draws the scene relative to an origin that follows the camera, on WebGL2 and WebGPU. Positions in the scene stay world coordinates. Groups, instances, lights, shadows, ribbons, terrain, crowds, area lights, reflection probes, volumetric fog with its lights, the level and sea floor of an ocean, the wakes of moving bodies and the camera move with it, and the camera, picks and gizmo drags are still reported in world coordinates. A model keeps the precision of its own placement (about 1 cm at 100 km). Don't move an ocean's `Level` or a fog's `BaseHeight` yourself.
  - Some things don't follow the origin yet. Deformable simulations, GPU particles in flight, water pools, projected decals, `ElioVFX` emitters, the copies of a `VisBuffer` asset, the global illumination grid and foliage without a terrain stay at raw world coordinates, so they are drawn in the wrong place once the origin moves. The waves and foam of an ocean, a terrain's texture and its fine colour noise jump when the origin moves. After that a vessel and `SetProbe` follow the waves in world coordinates, which are no longer the drawn ones. Haze and clouds count from the origin. With `SnapToCell`, a terrain texture whose scale divides the snap step evenly stays in place.
  - `Environment.WorldStream` with a `ManifestURI` streams a partitioned world: the models of the cells near the camera, then each cell's HLOD proxy (`assetpipe/hlod`, in one plain material), then impostor billboards (`assetpipe/impostor`, the nearest view). Raise the camera's `Far` to see them. An impostor atlas is read as an 8 x 8 hemisphere grid of 1024 px with 2 px padding; add `#grid=4&size=128&padding=2&mode=full-sphere` to its URI for another. The Go comments give each field's range and default.
  - `scene.NewFloatingOriginState(scene.DefaultFloatingOriginConfig())` maintains 512 m cell coordinates with a 1024 m shift threshold + 128 m hysteresis (`Update`, `RebasePoint`, `RebasePoint64`, `ComputeLocalModelMatrix`, `ComputeLocalViewMatrix`, and 32-byte `PackCellOffsetRecord`).
  - `worldstream.BuildWorldStreamManifest` partitions world placements into deterministic `WorldCell` manifests (`"GWS1"` binary or JSON) with HLOD (`DefaultHLODDistance = 512`) and octahedral impostor (`DefaultImpostorDistance = 1536`) tiers, ranked at runtime via `worldstream.RankCellsForCamera`.
- **Deterministic CCD & Active Ragdolls (`physics/ccd.go`, `physics/ragdoll.go`)**:
  - Swept continuous collision detection engages automatically when displacement exceeds `0.5 * minRadius`, breaking tie hits deterministically by collider index.
  - `physics.NewActiveRagdoll(w, spec)` constructs articulated `RagdollJointConeTwist` / `RagdollJointHinge` / `RagdollJointFixed` constraints driven by per-bone PD motor stiffness/damping/torque targets.
- **Motion Matching, Full-Body IK & 3D NavMesh (`motion/animgraph`, `assetpipe/navbake`, `game/navmesh`)**:
  - `animgraph.NewMotionMatcher(db, skel)` searches and steps trajectory/pose databases deterministically (`Search`, `Step`), and `animgraph.SolveTwoBoneIK` applies analytical law-of-cosines IK reaches.
  - `navbake.Bake` voxelizes triangle geometry into deterministic `.gsnm` `navmesh.NavMesh` assets supporting `FindNearestPoly`, `FindPath`, and `Raycast`.

---

## 7. Zero-Allocation Worklet HRTF Audio & Occlusion (`game/audio/worklet`, `game/audio`)

- **Binaural Worklet DSP (`game/audio/worklet/hrtf.go`)**:
  - `worklet.NewHRTFPanner(worklet.DefaultSampleRate)` spatializes mono 128-sample WebAudio quanta (`QuantumFrames = 128`) into stereo using a 4-stage PCA directional IIR cascade (`PCABasisCount = 4`), fractional Woodworth ITD delay lines (`ComputeITDSeconds`), and an occlusion low-pass biquad with zero heap allocations on the audio thread.
  - `worklet.BinauralMixer` manages a fixed `MaxBinauralVoices = 32` pool and `SPSCRing` / `StereoSPSCRing` lock-free transfer rings.
- **Raycast Acoustic Occlusion (`game/audio/occlusion.go`)**:
  - `audio.NewOcclusionSolver(audio.OcclusionConfig{})` traces up to `MaxDirectOcclusionRays = 9` aperture rays plus `MaxReflectionRays = 10` early-reflection probes via any `RaycastFunc` (`physics.World.Raycast` or `scene.Raycast`), returning smoothable `OcclusionResult` values (`SmoothOcclusion`, `ApplyOcclusion`).

---

## 8. Two-Way motion studio, W3C `traceparent` & Cross-Language LSP (`dev`, `telemetry`, `lsp`)

- **Inspector Two-Way Writeback (`dev/studio.go`)**:
  - `(*dev.Server).StudioHandler()` serves `POST /gosx/dev/studio` (`dev.StudioCommitPath`), dispatching `dev.StudioEdit` payloads to `ApplyStudioEdit` / `ApplySourceEdit`.
  - Edits use Go `go/ast` and `.gsx` tree-sitter CST byte offsets so only safe literal `Vector3`, `float`, `string`, and `bool` values are updated (with `Expected` conflict detection).
- **W3C Trace Context Propagation (`telemetry/otel_traceparent.go`)**:
  - `telemetry.ParseTraceparent`, `FormatTraceparent`, `ExtractHTTPTrace`, `InjectHTTPTrace`, `HTMLTraceMetaTags`, and `TraceMiddleware` propagate W3C `traceparent` and `tracestate` headers from HTTP requests into SSR `<meta name="traceparent">` tags and WASM/studio spans.
- **Cross-Language LSP (`lsp/selena_elio.go`)**:
  - `lsp.BuildCrossLanguageIndex`, `AnalyzeCrossLanguage`, `CompleteCrossLanguage`, and `HoverCrossLanguage` index symbols and validate uniform/binding references across `.gsx`, `.go`, `.sel`, and `.elio` files.

---

## 9. N-Player Rollback, WebTransport, Edge Bundles & Stability (`netplay`, `cmd/gosx`, `docs/STABILITY.md`)

- **Deterministic Rollback & Replay (`netplay`)**:
  - `netplay.ComputeIdentity`, `netplay.Checksum`, and `netplay.Replay` (`"GXNPRPL\x00"` binary format with periodic `ReplayCheck` digests) verify zero-divergence deterministic re-simulation across peer rollbacks. See [the netplay guide](netplay.md) for session configuration, relay arbitration, and N-player session scaling.
- **Edge Bundles & Deployment (`cmd/gosx`)**:
  - `gosx build` / `cmd/gosx` emits static/edge deployment artifacts (`dist/edge/worker.js`, `dist/platform/deployment.json`, `dist/platform/vercel.json`) with Brotli/gzip content negotiation and hashed immutable `/assets/` and `/gosx/` caching.
- **Module Boundaries & Stability Tiers**:
  - Root `go.mod` dependencies stay strictly minimal; optional transports (such as WebRTC and WebTransport) live in nested modules so core builds stay lean. See [stability tiers](STABILITY.md) for package readiness levels and wire ABI contracts.
- **Streamed Multi-Tile Terrain (`terrain-tiles`)**:
  - `bootstrap-feature-scene3d-terrain-tiles.js` loads lazily only when `environment.terrain.tiles` is non-empty (`(*sceneprobe.Probe).NeedsTerrainTiles()`), keeping single-terrain scenes on the base `bootstrap-feature-scene3d-terrain.js` chunk. It streams tiles with load/unload radius hysteresis, blends shared edge and corner normals symmetrically, rebases tile bounds across floating-origin shifts, and disposes evicted tile GPU/GL resources.
