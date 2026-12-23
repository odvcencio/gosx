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

---

## 5. Content-Gated Rendering: VisBuffer, VSM, TAAU, Hair/SSS, GI & Path Tracer (`scene`, `island`, `assetpipe/meshlet`)

Advanced WebGPU pipelines are strictly opt-in and content-gated so standard scenes pay zero extra JS bytes or lazy chunk requests.

| Feature key | Go config type (`scene`) | Lazy chunk attribute (`island`) |
| --- | --- | --- |
| `visbuffer` | `scene.VisBufferConfig` | `data-gosx-scene3d-visbuffer-url` |
| `vsm` | `scene.VSMConfig` | `data-gosx-scene3d-vsm-url` |
| `taau` | `scene.TAAUConfig` | `data-gosx-scene3d-taau-url` |
| `hair-sss` | `scene.HairSSSConfig` | `data-gosx-scene3d-hair-sss-url` |
| `gi` | `scene.GIConfig` | `data-gosx-scene3d-gi-url` (+ `gpu-bvh`) |
| `pathtracer` | `scene.PathTracerConfig` | `data-gosx-scene3d-pathtracer-url` (+ `gpu-bvh`) |
| `elio-vfx` | `scene.ElioVFXConfig` | `data-gosx-scene3d-elio-vfx-url` |
| `elio-synth` | `scene.ElioSynthConfig` | `data-gosx-scene3d-elio-synth-url` |

- **Detection & Resolution**: `scene.DetectLazyFeatures(propsJSON)` and `scene.ParseLazyFeatures(propsJSON)` scan `Scene3D` props; `island.Renderer.ResolveLazyChunks` emits `<key>-url` and `<key>-integrity` attributes only for enabled keys (plus `data-gosx-scene3d-gpu-bvh-url` when `gi` or `pathtracer` is active).
- **Packed assets (opt-in)**: `scene.VisBufferConfig{Enabled: true, PackedAssetURL: "/models/rock.gvm"}` draws a lattice-packed meshlet asset through the visibility buffer. Build the asset with `meshlet.BuildDAG`, `meshlet.PackDAG` and `PackedAsset.MarshalBinary`. The GPU picks each cluster's level of detail so its error stays under `LODErrorPixels` (default 1 px), culls clusters against the frustum and their normal cone, and issues one indirect draw. The path needs only core WebGPU: no `indirect-first-instance`, no `primitive-index`, and at most five storage buffers per stage. The packed asset keeps every detail level resident, so it costs about as much GPU memory as a 32-byte-per-vertex pool of the full-detail mesh. It does not reduce memory. WebGL2 cannot draw it: the scene's ordinary meshes still draw, the packed asset does not, and `VisBufferConfig.NeedsWebGPU()` reports the need. Set `RequiredCapabilities: scene.RequireWebGPU()` when the asset is essential.
- **Geometry & Acceleration Baking**: `assetpipe/meshlet` (`Build`, `BuildDAG`, `SelectDAGCut`) builds deterministic 64-vertex / 124-triangle meshlets and QEM LOD DAGs; `scene/gpu_bvh_pack.go` builds 16-byte-aligned `"GBVH"` v1 SAH BVH packs.

---

## 6. 64-Bit Floating Origin, World Streaming, Physics, Motion & 3D NavMesh

- **64-Bit Floating Origin & World Streaming (`scene/world_stream.go`, `assetpipe/worldstream`, `assetpipe/hlod`, `assetpipe/impostor`)**:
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
