# Scene3D v1 support contract

Use the [renderer reference](scene3d-renderers.md) to check feature availability and material approximations on each browser backend.

This document defines the narrow Scene3D v1 boundary. It is a convergence
contract, not a claim of generic Three.js parity and not a claim that every
row is complete today. The executable source of truth is
`scene/harness/testdata/v1-corpus.json`; CI validates that manifest and every
evidence anchor with:

```sh
go test ./scene/harness -run '^TestV1CorpusContract' -count=1
```

The manifest uses two states. `targetBackends` names the backend closure target;
only an `enforced` row is a support claim, and every such target must be covered
by typed test evidence with an exact CI job, step, and command owner.

- `enforced`: automated evidence exists in a normal CI lane.
- `blocked`: the v1 requirement still needs implementation or executable
  end-to-end proof and therefore carries no CI-owned evidence claim. Scene3D
  v1 is not complete while any row is blocked.

## v1 boundary

### Renderer status outputs

Place one Scene3D mount and its status outputs inside a
`data-gosx-scene3d-status-scope` element. The scene updates these outputs when
its renderer changes; applications do not need a script or an observer.

```gsx
<section data-gosx-scene3d-status-scope>
  <Scene3D {...sceneProps} />
  <output data-gosx-scene3d-status="renderer">starting…</output>
  <output data-gosx-scene3d-status="adapter">waiting for adapter details…</output>
</section>
```

`renderer`, `adapter`, `fallback`, `quality`, and `frame-p95` are supported
status kinds. Adapter text comes from the running renderer's published truth,
including a software adapter or a backend fallback. It remains plain text and
reports unavailable details explicitly; it does not certify hardware speed.

### Checked scene compilation

A typed `scene.Props` can be validated and lowered in one checked step:

```go
compiled, err := scene.Compile(props)
if err != nil {
    return err // the message names the authored path, e.g. nodes[0].children[2]
}
_ = compiled.IR
```

`Compile` walks the graph before lowering it and reports the first problem
it finds: a pointer node that reaches itself (a cycle), nesting deeper
than `scene.MaxSceneGraphDepth`, two nodes with the same ID, a NaN or
infinite number in any authored field (positions, rotations, geometry,
material uniforms, camera, control speeds, frame pacing and nested
walk/optics configuration), a material uniform value JSON cannot carry, a
typed-nil geometry or material on a mesh, an invalid `Text3D`, or a
reference lowering cannot resolve. It then serializes the lowered scene
once, so a serialization failure is an error too, never a silently empty
scene.

References are checked against what lowering actually resolves, not just
against the list of authored IDs. A label, sprite, HTML or text target
must name an anchored node — a mesh, model, group or LOD group; another
label is not an anchor, and a model with no source is skipped by lowering
and anchors nothing. A label may name a mesh that appears later in the
graph, because labels resolve after the whole graph lowers. Transform
controls are different: they resolve their target where they appear, so
the target must be an anchored node placed before the controls. An
animation channel must target a named root that produces an animatable
record. A flattened group cannot be targeted, even when it has an ID.

Reusing one pointer subtree in several places is allowed when it is not
its own ancestor, but expanding it twice duplicates any IDs it carries,
which `Compile` reports. The same goes for collisions with the IDs
lowering generates for unnamed nodes (`scene-object-1`,
`scene-group-1`, ...): a scene that names a mesh `scene-object-1` next
to an unnamed mesh is rejected, in either order. `InstancedMesh.ParentNode`
is not checked: an absent parent there is the documented world-space
fallback, and the named node may be a vessel part outside the graph.

Use `scene.CompileSpread(props)` when adding declarative children to a
typed scene. Keep the returned `*scene.Composition` with its spread map.
It preserves reserved IDs (including flattened groups), anchor positions
for controls, and backend requirements while you compose the scene.

Server rendering checks both `<Scene3D {...props}>` and a typed
`<Scene3D scene={data.scene} />`. The named attribute takes only the
compiled scene payload. Use a spread to include camera and control
settings as well. A bad graph fails the render even when a wrapper
forwards the props. Rendering also fails if an override cannot be serialized
(for example, `maxFPS={data.rate}` with a NaN rate) or a child reuses a
reserved ID. Both `AxesHelper` and `TransformControls` reserve their authored
IDs as well as the IDs of the records they generate.

The older `Props.SceneIR`, `LegacyProps` and
`GoSXSpreadProps` entry points keep their existing unchecked behavior.

To walk a graph yourself — value and pointer nodes alike — with each
node's authored path, parent, depth and accumulated ancestor transform,
use `scene.WalkGraph`:

```go
err := scene.WalkGraph(props.Graph.Nodes, func(visit scene.GraphVisit) error {
    fmt.Println(visit.Path, visit.World.Position)
    return nil
})
```

### Optical instruments

For a mounted perspective scene with `ControlZoom` enabled, dispatch
`gosx:scene3d:optical-zoom` directly on its Scene3D engine element with
`detail: { factor: 3 }` to magnify the view. Factors are finite numbers from
1 to 8; factor 1 restores the underlying wheel/pinch zoom. Magnification
changes the projection FOV, including portrait framing, without moving the
camera, detaching a sailing helm, changing a held course, or starting another
animation loop. Orthographic cameras keep their existing projection.

The engine emits the bubbling `gosx:scene3d:optical-zoom-state` event with
`detail: { factor }` when accepting a factor or clearing it on camera/scene
reset. Scope listeners to the engine that owns the instrument. Malformed
factors and events originating in child elements are ignored. Applications
should put instruments away on page exit and keep controls accessible while
the view is magnified. Blackglass Coast demonstrates this with its spyglass
and Go-authored chart destinations.

### Material detail layers

`StandardMaterial.Detail` and `Model.Detail` add world-space albedo, normal, and
roughness maps on WebGL2/WebGPU. Model detail preserves each glTF primitive's
base material. Nil detail emits nothing and retains the existing shader.
PNG/JPEG/KTX2 use the existing loaders; missing, pending, or failed channels are
neutral. Canvas and preview renderers show the base material.

Browser defaults: 2 metres per tile, normal scale 1, albedo mix 0.6, roughness mix
0.5, slope blend 30–45 degrees, fade 8–14 metres, stochastic tiling enabled.
Go omits zero numeric settings; prop-bag scenes can express explicit zero mixes.
Ground uses world XZ; Steep uses triplanar `abs(baseNormal)^4` weights and signed
axis bases. Nil Steep uses Ground everywhere. `Triplanar` overrides both layers.
Three hashed patches receive random offsets/quarter turns and normalized cubic
barycentric blending. Explicit unrotated gradients prevent mip seams. Use
tileable natural detail maps; the sampler does not synthesize missing edges.
Albedo applies clamped `base * mix(1, 2*detail, AlbedoMix)`; roughness blends from
base to the detail map's red channel; UDN normal blending preserves the base map.

`1 - smoothstep(FadeStart, FadeEnd, cameraDistance)` controls all channels.
Gradients precede the fade branch: zero detail samples beyond FadeEnd or when
quality disables detail. Programs/pipelines append `-detail` to the existing
PBR variant; camera/quality changes update uniforms without recompilation.

Packed 512×512 mipmapped arrays cost one sampler and about 5.33 MiB per atlas,
plus cached source textures. All maps present: at most 6 samples for Ground,
18 for Steep, 24 during their blend (36 if Ground is also triplanar). Axis-aligned
surfaces cost 6; missing channels reduce samples; disabling stochastic divides
bounds by three. Oblique surfaces exceed the 12-sample target to preserve all
projections and patches. Packing resamples larger maps and runs when textures
change. Detail instances use the existing per-mesh GPU culling fallback.

Adaptive survival disables detail by default; `qualityProfiles.*.detail` can
override it. `QualityRung.Detail` overrides off at rung zero/on above it.
`node scripts/validate-scene-detail-shaders.mts` validates GLSL/WGSL without a
browser. These tests cover contracts and shader validity, not visual acceptance.

Scene3D v1 targets common browser product viewers, configurators, simulation
dashboards, and interactive scenes. Its supported boundary is:

- WebGPU and WebGL2 consume the same SceneIR semantics. Capability fallback is
  allowed, but a backend must not silently render a scene it cannot represent.
- Typed scene graphs provide deterministic nesting and full translation,
  rotation, and scale semantics on leaves and groups, including matching
  raycast/pick behavior.
- Uncompressed glTF/GLB 2.0 supports single and multiple buffers, data URIs,
  same-origin external buffers, embedded images, bounded and sparse accessors,
  ordinary primitives, existing skin/morph support, and imported animation.
- Imported animation supports `LINEAR`, `STEP`, and `CUBICSPLINE` for
  translation, rotation, scale, and morph weights. The existing mixer
  play/stop/fade/loop/weight surface is the v1 action boundary.
- The currently tested standard material/texture subset is supported.
  The browser decodes meshopt directly. The asynchronous loader can use
  [self-hosted Draco and Basis decoders](scene3d-codecs.md). Draco handles
  triangles. Basis transcodes supported GPU block formats rather than passing the
  source KTX2 container through to a GPU; its ordinary-image fallback is a lazy
  RGBA PNG from level zero. Basis accepts single-layer, single-face images.
  Portable authored PNG/JPEG fallbacks remain usable without the Basis codec;
  KTX2-only textures need the configured decoder. WebGL2 mip streaming is not
  supported.
- Desktop orbit/fly/first-person controls, pointer lock, picking, object drag,
  and transform-gizmo commits are the v1 interaction boundary.
- Browser post effects run in declaration order. Native rendering runs custom
  passes with a supported WGSL fragment shader. A pass without WGSL produces
  `scene.native.custom_post_skipped`. Headless previews can run a registered
  Go implementation for the same pass. Without one, they copy the input and
  report `scene.native.custom_post_passthrough` with the pass name.
- Hub updates either emit complete commands or reject a remount-required diff
  atomically. Generic hydration must not discard Scene3D command output.
- A corpus route must publish measured p95/p99 frame evidence and stay inside
  the existing JavaScript, network, WASM, and performance budgets.

Set `scene.Props.RenderBeforeModels` to `scene.Bool(true)` to draw the first
frame without waiting for glTF or other model assets. Sky, water, lights, and
non-model nodes render while models load; hydration keeps its existing commit
behavior and schedules a render with reason `models` when it settles, including
failure. Transition priming and progressive-model setup still follow hydration.
Disposal or mount replacement prevents late hydration from rendering the old
scene. A nil prop emits no `renderBeforeModels` key and preserves existing wire
bytes; nil or false keeps the wait for models. The mount reports the selected
startup path as `before-models` or `after-models` in
`data-gosx-scene3d-first-frame`.

## Opt-in walking

Set `Props.Controls: scene.ControlFirstPerson` and `Props.Walk: &scene.Walk{}`
for grounded browser navigation. Omitting Walk keeps the existing free camera.
`scene.NewWalkGround(minX, minZ, sizeX, sizeZ, cols, rows, heights)` encodes a
row-major heightfield (columns along +X, rows along +Z); invalid dimensions or
sample counts panic. Sampling is bilinear and clamps at grid edges. Without a
heightfield, the ground is the Y=0 plane.

The browser defaults to a 1.7m eye height, 0.35m body radius, 1.6m/s walking,
2.2× sprint, a 38° slope limit, 0.3m steps, 0.03m head bob, and 2.2 radians per
1000px of look movement. Ground following starts on movement and eases from
the authored pose over about 0.15s. Collision queries use the body's circle at
feet height against cylinders, rotated boxes, and sphere slices. Bounded travel
steps prevent tunneling; rejected movement slides along each horizontal axis.
An uphill probe distinguishes short ledges from continuous steep slopes. Bounds
limit the feet position; water defaults to a 0.55m maximum depth. These authored
collision shapes are independent of visible scene geometry.

Click for pointer lock, use WASD or up/down arrows to move, left/right arrows to
turn, PageUp/PageDown to pitch, Shift to sprint, and Home to reset. Keyboard input
requires canvas focus or pointer lock. Touch uses a left-side joystick and
right-side drag; connected gamepads use the two sticks. Set `Gamepad` to false
to disable pads, `HeadBob` to zero to disable bob, and `Hint` to `"none"` to hide
the hint. Reduced motion always disables bob. The joystick and hint have
`gosx-scene3d-walk-*` classes for styling.

A button with `data-gosx-scene3d-reset="mount-id"` restores the start pose; an empty
value targets the only Scene3D mount on the page. The mounted handle exposes
`resetCamera()`, and `window.__gosx.scene3d.resetCamera(mountId)` is available
once walking loads. Camera output signals and telemetry use the existing control
path. The controls frame loop stops when idle, except while a gamepad is connected.
`bootstrap-feature-scene3d-walk.js` is advertised only when a scene carries walk
props and fetched only for first-person walking. Evidence lives in
`scene/walk_test.go`, `island/island_test.go`, and `client/js/scene3d-walk.test.ts`.

## Orbit target and camera commands after mount

For touch and keyboard access, wrap one orbit scene and its buttons in a
`data-gosx-scene3d-control-scope` element. Use
`<button type="button" data-gosx-scene3d-orbit="reset">Reset view</button>`
to restore the camera. Other actions are `left`, `right`, `up`, `down`,
`zoom-in` and `zoom-out`. Each press moves one keyboard step within the
scene's orbit limits. Nested scopes operate independently.

With `Controls: scene.ControlOrbit`, `ControlTarget`, `ControlMinDistance`,
`ControlMaxDistance` and `ControlPitchLimit` set the orbit at mount. They can
change afterwards, and the player's mouse orbit continues from the new target
without a jump:

- A camera carries them: `scene.PerspectiveCamera{..., Orbit: &scene.Orbit{Target: t}}`
  through `Scene3D.SetCamera`, or in a dispatched `scene.SetCameraCommand`. The
  mounted camera takes the camera's position and faces `Orbit.Target`. A camera
  without `Orbit` keeps the current target, so the camera faces it from its new
  position. A zero limit leaves that limit as it is; the target is always applied.
- `Orbit.MinPitch` and `Orbit.MaxPitch` bound the camera's elevation above the target's
  horizon on each side (radians; pointers, so zero is a value) and replace that side of
  `PitchLimit`. `Orbit.MinHeight` is a world-y floor: the camera stops on it when dragged or
  zoomed, at any distance. It is a fixed height and does not follow the waves.
- `Scene3D.SetOrbit(ctx, scene.Orbit{...})`, the handle method `setOrbit(orbit)` and
  `__gosx.scene3d.setOrbit(mount, orbit)` change the target and limits only. The
  camera keeps its position and turns to the target.
- A Go-side update of `Props` whose `ControlTarget` or limits changed reaches the
  controls through `scene.DiffIRCommands(prev.CanonicalIR(), next.CanonicalIR())`.

`Scene3D.Dispatch` with a camera command moves the camera the same way
`Scene3D.SetCamera` does, including after the user has orbited. Evidence lives in
`client/js/runtime-02-scene-orbit-target.test.ts`,
`client/js/runtime-02-scene-camera-commands.test.ts` and `scene/orbit_test.go`.

## Executable corpus status

| Corpus ID | Current state | Closure needed |
| --- | --- | --- |
| `gltf-single-buffer-textured` | enforced | The embedded PNG must produce four texture colors. Hosted checks include a white-image control. The hardware run checks screenshots of both presented canvases. |
| `gltf-multi-buffer-external` | enforced | Indexed data-URI and same-origin external buffers are tested. |
| `glb-bin-plus-external` | enforced | GLB BIN buffer 0 plus external buffer 1 is tested. |
| `gltf-sparse-embedded-image` | enforced | Sparse overlays and embedded bufferView images are tested. |
| `gltf-meshopt-rejection` | enforced | The loader decodes compressed GLBs to the same mesh as uncompressed GLBs. If the decoder is missing, the error names `EXT_meshopt_compression`. |
| `gltf-draco-rejection` | enforced | A required Draco primitive fails with a named error when no decoder is configured. |
| `gltf-basis-ktx2-policy` | enforced | The loader initializes the optional Basis decoder on demand. Separate checks cover missing decoders and transcoded block upload; source KTX2 bytes are not directly uploaded. |
| `gltf-cubic-trs-morph` | enforced | Hosted checks compare TRS and morph channels to the cubic fixture. Hardware checks compare the projected silhouette to the analytic pose at three clip times. Seeking back to zero must restore the same pixels. |
| `nested-group-scale-pick` | enforced | Nesting is proven in Go: scene lowering and `scene.RaycastGraph` handle nested non-uniform scale (`scene/group_scale_affine_test.go`), and VM lowering does too (`client/vm/scene_group_scale_test.go`). Rendering and pick are proven per backend. WebGPU and WebGL2 (hosted Chrome, `scene3d-v1-browser-renderer-proof`): the renderer draws one triangle under a scaled, reflected parent matrix, and a pointer pick at a pixel only the scaled triangle covers reports the world point and depth derived from that matrix; the check fails if the pick ignores the scale. Native preview (Go test `TestHeadlessNestedGroupScaleNormalsWindingAndPick`): the lit path shades with the inverse-transpose normal, discards fragments whose winding disagrees with the matrix's orientation, and its pick agrees with `scene.RaycastGraph`, under nested non-uniform scale, a reflection and nested uniform scale. Not proven: the browser fixture hand-writes one pre-composed parent matrix instead of nesting groups, the browser proof checks pick and transforms but not normals, and the native shadow depth pass does not yet discard by orientation. |
| `desktop-controls-picking` | enforced | Orbit/first-person controls and picking stay inside the v1 boundary. |
| `desktop-gizmo-commit` | enforced | The desktop browser proof drives fly controls with pointer lock, drags a mesh and verifies one transform commit and its output signal on WebGPU and WebGL2. |
| `ordered-post-custom-uniforms` | enforced | Two Node tests (WebGPU and WebGL2, run against fake GPU devices, not real-GPU evidence) run a custom pass, tone mapping, and a second custom pass in declaration order, then send a live uniform patch through the post-uniforms scene command. The next frame uploads the new value and creates no shader module, pipeline, or program. They cover custom passes around tone mapping. |
| `native-preview-degradation` | enforced | The `render/bundle` tests check the pixels for a registered headless post effect and the identity fallback when it has no CPU implementation. The `scene/preview` tests check that callers receive the diagnostic. |
| `hub-command-diff` | enforced | Diffable fields produce a lossless command stream. |
| `hub-remount-atomic-reject` | enforced | Remount fields reject before mutation or watcher notification. |
| `scene-p95-budget-route` | enforced | The hardware runner records both backends on a clean revision. `scripts/scene3d-frame-evidence.mts` recalculates p95 and p99 from every submitted interval and checks the runtime hashes and budgets. |
| `static-shadow-layer` | enforced | `StaticShadow` meshes cast into one extra depth layer per directional light, fitted to the marked meshes and drawn only when the light direction or a marked mesh changes. Proven by layer: the Go IR carries the flag (`scene/static_shadow_test.go`); the native renderer draws the layer once and keeps marked meshes out of the cascades (`render/bundle/static_shadow_test.go`), and the headless rasterizer shades geometry the cascades miss (`TestStaticShadowShadowsGeometryTheCascadesMiss`); the WebGPU and WebGL2 passes, layer counts and uniforms are Node contract tests on the fake device (`client/js/scene3d-static-shadow.test.ts`). Pixels on a real GPU: `TestStaticShadowOnTheGPU` (`e2e/scene3d_static_shadow_e2e_test.go`) compares both browser backends with a cascade-shadowed reference and the native oracle; it runs on a GPU runner and is not a CI lane. Not supported, and not drawn silently: spot lights, skinned, crowd and instanced meshes ignore the flag, and custom Selena materials that sample the cascades by hand do not read the layer. |
| `generic-adapter-command-envelope` | enforced | ABI 4 returns a strict versioned initial-command envelope; real WebGL2/WebGPU WASM mounts prove stale suppression, targeted hub application, and atomic remount rejection. |

## Features beyond the v1 checks

Use the table above to see which behaviors CI verifies for v1. Several other
features have narrower tests or require application code.

- The [animation graph](scene3d-animation.md) blends masked layers and can
  retarget clips. The [rig tests](../client/js/scene3d-animation-graph.test.mts)
  check two-bone IK, foot placement and retargeting across different rigs.
- [GoSX Studio](scene3d-studio.md) can preview materials locally or connect to
  a running project. Editing a preview and saving a source file are separate
  operations.
- The [WebXR helper](scene3d-xr.md) supplies a view and projection for each
  eye on WebGL2. The application draws each view. Test it on the target headset.
- [Draco and Basis](scene3d-codecs.md) require self-hosted decoders for assets
  without a portable ordinary-image fallback. KTX2-only Basis textures need the
  Basis decoder for block transcoding or the lazy level-zero PNG fallback. The
  browser ships its meshopt decoder with the glTF loader.

## Explicit non-goals

The v1 release checks do not require the following features.

- Feature or performance parity with other engines across all workloads.
- WebXR headset certification.
- Bundled Draco and Basis decoders, raw KTX2 passthrough, or WebGL2 mip streaming.
- Comprehensive animation and Studio workflows, CSG, NURBS or a modeling kernel.
- Advanced TAA, SSR or motion blur.
- Full visual parity among native renderers on macOS and Linux.
- General mobile touch, pinch and gamepad controls.
- SH light probes and custom vertex attributes.
- Alpha-mask-aware shadows across every caster path. WebGPU and WebGL2 apply a
  material's cutoff on static, instanced, skinned and morphed meshes with UVs
  and a ready base texture.
  Native and headless bundle shadows also test texture alpha. Paths without the
  required texture or coordinates can still cast a closed silhouette.

## What the hosted browser checks cover

The hosted CUBICSPLINE test compares poses and rendered pixels on a private
WebGPU texture. Actual WebGPU canvas presentation remains part of the release-pinned hardware
check. Use the GPU procedure below to verify presentation and frame timing.

## Completion rule

Scene3D v1 is ready only when the manifest has no `blocked` rows, the named CI
lanes are green, budget changes are backed by measurements, and real WebGPU
hardware evidence exists for the release-pinned corpus. The manifest check
verifies that each case names its tests and CI owner. It cannot verify the
hardware run.

### Check a release on a GPU

The `water-webgpu-certification` job runs on trusted branches when the
repository has a `WATER_WEBGPU_RUNNER` label. Set `WATER_WEBGPU_CHROME` to
the Chrome executable on that runner. The job uploads the revision, adapter,
script hashes, frame intervals, canvas captures and inspector screenshots.
It also checks the cutout shadows, sky lighting, motion vectors, material maps,
post effects, neural models, meshlet draws, crowd culling and GPU sorting on
the same machine.
A skipped job leaves the release without hardware evidence.

To reproduce the run, use a clean checkout, Node 22.23.4 or later, Chrome
with hardware acceleration and `playwright-core@1.58.2`. Set
`GOSX_CHROME_BIN` to the executable. Keep the output outside the checkout.

```sh
out=$(mktemp -d)
node scripts/scene3d-browser-proof.mts --release="$(git rev-parse HEAD)" --frames=1800 --out="$out"
node scripts/scene3d-frame-evidence.mts "$out"
```

The second command rechecks an extracted artifact against the current commit,
including the raw intervals and the size of the drawing buffer. The material
check uses physical lighting so the packed occlusion channel affects indirect
diffuse light. It turns parallax off and back on, then checks that the original
surface returns. The inspector stays open for all three captures.

Each backend draws 49 objects at 640 × 360 while the camera moves. The first 90 frames
warm the renderer. The next 1,800 frame intervals determine p95 and p99
under the `scene3d` profile in `perf/budgets/default.json`. Use
`--scale=3 --extra=1951` without `--release` to profile 2,000 objects at
1920 × 1080. Keep that stress run separate from release results.

To check crowd culling on the same adapter, run the following command.

```sh
node scripts/scene3d-crowd-webgpu-bench.mts --verify agents=5000,7800 frames=240
```

The check compares the final image with culling off, frustum culling on
and occlusion culling on. It checks indirect draw counts and queue submissions
and allows two pixels at equal-depth edges to change at 640 × 360.

## Frame completion timing

Renderer `render` calls return `submitted`, `pending`, `empty`, or `failed`.
Only `submitted` advances mount readiness and requested frame receipts; water
and world wrappers must preserve the outcome of the complete composition.
Adapters that previously returned no value must return the outcome of their
underlying renderer when migrating to v0.57.15. An absent return value never
certifies submission. This contract does not certify GPU completion or display
presentation.

`window.__gosx_scene3d_debug.inspect(surfaceID).frameTiming` gives a snapshot
for the selected surface. Get IDs from `listSurfaces()`. Reading the snapshot
does not consume the sample used by adaptive quality.

- `gpuMS` is elapsed GPU time for the complete frame. WebGPU uses standard
  timestamp writes before and after the frame encoder. WebGL uses
  `EXT_disjoint_timer_query_webgl2` around the full render call. Both include
  water, world geometry, and post effects. They exclude display scanout and
  asset uploads that occur outside the frame.
  On NVIDIA adapters, the frame encoder also runs the GPU-driven crowd
  frustum checks for the camera and shadow lights. Their time is included in
  `gpuMS`. Other adapters submit those checks separately to avoid a device
  loss seen on Metal. The time spent on those separate checks is excluded.
  All adapters count the in-frame occlusion check.
- `source` is `gpu-timestamp`, `webgl-timer`, or `none`. `scope` is `frame`.
  `frameSeq` identifies the measured frame; asynchronous readback can lag the
  current frame. `atMS` is the time when the result was read.
- `status` is `measured`, `pending`, `unavailable`, `stale`, `disjoint`,
  `failed`, or `disposed`. Only `measured` has a numeric `gpuMS`. A result is
  stale one second after readback. Missing hardware timers do not produce a
  CPU estimate in `gpuMS`.
- `cpuSubmitMS` measures the CPU render call. `frameIntervalMS` measures the
  time between render calls. `submitAtMS` identifies the latest CPU sample.
  These values are separate from GPU time and can refer to a later frame.

Each backend uses at most three frame queries. A full ring skips a timing
sample without delaying rendering. Readback never waits inside the render
call. WebGL discards all pending results after a disjoint event. A device or
context loss invalidates GPU samples. Renderer replacement starts a new ring.

### HDR post processing

When a WebGPU scene has post effects, the scene, auxiliary, bloom and MSAA
color targets use `rgba16float`. The canvas keeps its preferred presentation
format. At full resolution the last tone map, color grade, vignette or FXAA
pass can write directly to the canvas. If the renderer needs a separate
presentation pass, it copies one texel per pixel at full resolution and
filters linearly when scaling. Resize and post-effect changes rebuild
targets and pipelines with matching formats.

The tone-map effect applies the same display transfer as WebGL. Linear, ACES, and Reinhard modes apply gamma 2.2 after the curve. Filmic already includes its output response and gets no second transfer. Put bloom before tone mapping to select radiance above one. An explicit tone-map effect remains required; an identity or custom-only chain does not gain an implicit curve. Custom shader color conventions remain the author’s responsibility.

Set `scene.Bloom{Mode: "mip"}` to opt into mip-chain bloom on WebGL2 and WebGPU. The prefilter clamps linear RGB to 64, uses the maximum color channel for brightness, and applies a soft knee of half the threshold. `Scale` remains the prefilter resolution factor, defaulting to 0.5. Up to six levels halve each dimension, stopping before the short side would fall below eight pixels; a smaller initial target still works as one level. Each reduction uses 13 bilinear taps (outer offsets of two source texels and inner diagonals of one), with normalized weights. Upsampling adds a 3×3 tent with weights `[1, 2, 1] × [1, 2, 1] / 16` into separate scratch targets. The tent radius is `Radius / 5`, clamped to 0.25–2 source texels, with a default of one. The scene receives the resulting bloom multiplied by `Strength` in linear HDR before the following tone map. Resize and disposal release all levels and scratch targets. Empty and unknown modes retain the existing algorithm and emit no mode key from Go.

### Lighting a new scene

Load a model without adding any lights to preview its materials. WebGPU and WebGL2 light it from a cool sky and a warm ground, with a little ambient fill. This uses the existing hemisphere shader and takes no light slot or shadow map. Unlit materials keep their authored colors.

For a dark studio or a night scene, set the environment explicitly. For example, set `Environment.AmbientColor` to `"#000000"` with zero intensity. The renderer respects an explicit black environment. Adding lights selects the normal scene lighting path. A physical sky, an explicit lighting model or auto exposure also takes precedence over preview lighting.

### Browser sky

WebGPU and WebGL2 draw `Environment.Sky` behind the scene. Gradient stops are sRGB colors, blended in linear light by the world-space view direction. Camera translation does not move the sky. A sky by itself does not replace default environment lighting. Nil sky keeps the existing clear color.

Environment mode uses the IBL radiance cube when it is ready, then the legacy environment image. `EnvRotation` turns the sky around world Y. `Sky.Intensity` scales linear radiance; zero means one. `Sky.Blur` selects the available radiance mip range. WebGL2 generates mips for legacy images. WebGPU legacy images currently have one mip and stay sharp. Pending, failed, or absent maps use `HorizonColor`. The mount reports `data-gosx-scene3d-sky`: `none`, `gradient`, `environment-cube`, `environment-map`, `environment-pending`, or `environment-unavailable`. A shader setup failure reports `unavailable` on WebGL2. Canvas2D retains its flat background fallback.

Physical mode (`Sky{Mode: "physical"}`) draws an analytic daylight sky: Rayleigh and Mie single scattering after Preetham, Shirley and Smits (1999) in the real-time form of Hoffman and Preetham (2002), with a sun disk. `SunDirection` points toward the sun; `scene.SunDirectionFromAngles(elevation, azimuth)` builds it in degrees, with azimuth 0 facing -Z. Give the key `DirectionalLight` the opposite direction so shadows agree with the drawn sun. `Turbidity` (1-20, default 10), `Rayleigh` (0-8, default 2), `MieCoefficient` (0-0.1, default 0.005), `MieDirectionalG` (0-0.999, default 0.8) and `SunDiskRadius` (degrees, default 0.53; negative hides the disk) shape it; zero means the default. Three optional fields shape a golden-hour sky without losing the blue overhead; zero (the default) leaves the output unchanged bit for bit. `HorizonTint` (a `#rgb` or `#rrggbb` sRGB colour, decoded with gamma 2.2) and `HorizonTintStrength` (0-1) mix the tint into the radiance by `k = pow(1 - max(dir.y, 0), 3) * (0.5 + 0.5 * dot(dirXZ, sunXZ)) * strength`, so the horizon turns warm on the sun's side and the tint fades toward the zenith and away from the sun; the tint does nothing without a valid colour. `ZenithDarken` (0-1) multiplies the radiance by `1 - ZenithDarken * smoothstep(0.2, 1, dir.y)`, so the top of the frame reads deeper while the horizon glows. The Go model, both shaders, the ocean's sky reflection and the atmosphere haze and clouds use the same terms. The output suits the ACES tone mapper at an exposure near 0.5. The server fills any unset gradient stop from the same model, so Canvas2D shows matching colors. `Sky.PhysicalRadiance` evaluates the model in Go; with `ibl.CubeFromRadiance` it bakes IBL that matches the drawn sky. The mount reports `data-gosx-scene3d-sky="physical"`.

Night sky (`Sky.Night`, physical mode only) adds a seeded star field and a moon disc with phase to the sky pass on WebGL2 and WebGPU, and makes the ocean moonlit once the sun is down. Set the sun below the horizon (`SunDirection`) and give the sky a `&scene.SkyNight{}`. Nil keeps the sky and its wire as they were. Fields (zero means the default except where noted):

- `StarDensity` (0-1, default 0.5; negative hides the stars), `StarBrightness` (0-4, default 1) and `StarSeed` pick the field. The stars come from an integer hash of a cube-face grid, so the same seed draws the same stars on both backends and on every frame. A star fades out near the horizon and behind the moon disc. There is no twinkle.
- `MoonDirection` points toward the moon; a zero vector means 40 degrees up, opposite the sun's bearing. `MoonPhase` is the lunar cycle from 0 to 1 and wraps: 0 new, 0.25 first quarter (right half lit), 0.5 full, 0.75 last quarter. Zero is a new moon, so the zero `SkyNight` shows stars and no moon light. `Night.MoonIllumination()` gives the lit fraction.
- `MoonRadius` is the disc's radius in degrees (0-5, default 0.9, larger than the real 0.26 so the phase reads on screen; negative hides the disc and the moon's light). `MoonIntensity` (0-4, default 1) scales the disc and the sea light.
- The layer fades in as the sun passes from 1 degree above the horizon to about 18 degrees below it. Cloud cover (`Clouds.Coverage` times `Opacity`) dims the stars and the moon's light by up to 90 percent. The base physical sky is dimmed to a night blue while the layer is on, and the sea reflects the same dimmed sky.
- The ocean's key light changes from the sun to the moon as the night factor rises: the GGX glint path and crest scatter use the moon's direction and a radiance scaled by `MoonIntensity`, the cloud clearance (squared, so full cover leaves 1 percent of it), the lit fraction cubed (a half moon gives about an eighth of a full moon's light) and the moon's height (it fades out between about 3 degrees below and 6 degrees above the horizon). The key light takes the moon's direction when the moon's light exceeds the sun's; directions are never blended, so the path appears as soon as the sun's light fades, even with the moon opposite the sun. The same step caps the highlight so a dim moon (half, overcast) gives a dim path instead of a white one. `Sky.Intensity` scales the base sky only: a day cycle that sets it to 0.05 at night leaves the stars, the disc and the moon's sea light at full strength. Depth haze and god-ray scatter use the same key direction and dim their horizon by the night factor. A new moon draws as a dark disc (a faint earthshine) that hides the stars behind it. A new moon, a hidden moon or a set moon leaves the sea dark. The same terms give the sea a faint blue ambient light. Stars and the moon disc are not mirrored in the water's sky reflection; the glint path is the moon's reflection.
- A negative `StarDensity`, `StarBrightness`, `MoonRadius` or `MoonIntensity` hides the stars (the first two) or the moon (the last two). `StarSeed` matters modulo 9,973. By day the disc is a pale daytime moon at 30 percent brightness. A set moon fades its disc, halo and sea light between 3 degrees below and 6 degrees above the horizon. Canvas2D and `Sky.PhysicalRadiance` (so IBL bakes) ignore `Night`, and `Night` on a non-physical sky is dropped.
- Cost: the night branch runs only while the layer is visible (stars, a disc or a halo). It adds one integer hash per star cell and a disc test to the sky pass; it adds nothing to the ocean shaders. The disc is drawn by the sky pass, so a moon mesh is not needed (a mesh moon should set `PlanarReflection` false).

### Open ocean

`Environment.Ocean` draws an open sea that reaches the horizon on WebGPU and WebGL2. One draw of a camera-centred polar grid (no vertex buffers) carries six Gerstner waves sized from `WaveHeight` (significant height, meters), `WaveLength`, `WindDirection` (degrees; 0 travels toward +Z) and `Choppiness`. Per-pixel capillary waves fade out before they alias. The surface reflects the scene sky (the physical model when `Sky.Mode` is `physical`) with Fresnel weighting, adds a GGX sun glint, subsurface tint on crests (`ScatterColor`), whitecaps where the swell compresses, and fades into the sky at the horizon. With `Bathymetry` (a grayscale heightmap and its world extent) the water knows its depth: shallows turn `ShallowColor` and transparent over the terrain, waves shoal, foam lace rings the shore and every rock, a breaker line and a 9 s run-up surge (`Surf`) move up the beach. `Encoding: "signed-sqrt"` stores heights with fine steps near sea level; linear is the default. Low-end hardware gets four waves and a quarter of the grid. The ocean draws after opaque geometry with premultiplied alpha and writes depth; its horizon ignores the camera far plane. The ocean of each renderer ships in a file of its own, which a page loads with the renderer only when the scene declares an ocean. A scene that gains one later loads the file then. The mount reports `data-gosx-scene3d-ocean`: `none`, `loading`, `surface`, `shore`, `bathymetry-pending`, `bathymetry-failed` or `unavailable`. Canvas2D draws no ocean. The native renderer draws the sea and its shores; [its table](scene3d-renderers.md) lists the parts it leaves out. Opt-in geometry reflections are described below.

Sky draws share the scene target and post chain. They do not write depth. A water scene with a sky uses the world composite even when it has no imported models.

### Ocean geometry reflections

`Ocean.Reflections: &scene.OceanReflections{Mode: "ssr+planar", Resolution: 0.5, Strength: 1}` enables reflections on WebGL2 and WebGPU. Modes are `ssr`, `planar`, and `ssr+planar`; nil or an empty mode keeps the previous pipeline. Resolution defaults to 0.5 (range 0.125–1); strength defaults to 1. The ocean samples an opaque colour/depth capture with its filtered wave normal, marches at most 20 steps, refines a crossing with five binary steps, and rejects hits outside a depth thickness tolerance. Edge and roughness fades blend misses into a mirrored, sea-plane-clipped PBR render, then the physical sky. Visible custom shaders reflect through SSR; the planar fallback currently draws built-in PBR mesh objects. It draws every one of them except a mesh whose author sets `Mesh.PlanarReflection` (or `Model.PlanarReflection`, for every mesh of the model) to `scene.Bool(false)`; nil and true draw it. Position decides nothing: a bridge deck 200 m up and 950 m out reflects beside its pier, on WebGL2 and on WebGPU. Set false on geometry that stands in for the sky, such as a moon, a sun disc, a star shell or a dome. The sky already supplies its glint, and the mesh's mirror image would land in the near water as a hard-edged shape that no wave breaks up. The opt-out removes the mesh from the planar mirror only; the main view, shadows and screen-space reflections still see it. `Environment.Sky` is drawn by the sky pass, not as a mesh, so it needs no opt-out. `DiffScene` with `PatchObjectState` changes the flag as a compact state patch that does not resend geometry, and a reset to the default is an explicit true. The sun path combines the existing GGX glint with an anisotropic unresolved wave-slope distribution.

Balanced quality drops planar first and uses ten SSR steps. Survival quality releases reflection targets and uses the original sky reflection. QualityLadder selects survival at its first rung, balanced at intermediate rungs and full at its last rung. Camera changes update matrices and uniforms without compiling shader variants. Estimated desktop cost at 1440p: 0.8–1.8 ms for half-resolution captures, ocean SSR and a modest opaque fallback; geometry complexity affects planar cost. These are planning estimates, not hardware measurements. Canvas2D omits geometry reflections.

### Living physical sky

`Sky.Clouds: &scene.SkyClouds{Coverage: 0.45, Altitude: 1500, Scale: 3000, Speed: 8, Direction: 90, Opacity: 0.85}` adds a curved procedural deck to physical sky mode on both GPU backends and in the native renderer. Coverage is 0–1 (zero clears the deck); altitude and scale are metres; speed is metres/second; direction uses the ocean's degree convention. Browser defaults are 0.45 / 1500 / 3000 / 8 / 0 / 0.85. Go preserves zero markers for altitude, scale, speed and opacity. Noise stays in world coordinates and drifts smoothly, with derivative filtering. Beer attenuation, a powder term and a sun-facing silver lining use the physical sky's ambient and attenuated sun colour. Blue hour keeps ambient sky light. The ocean evaluates the same deck for its sky reflection.

Full quality uses five noise octaves; balanced uses three; survival removes the deck and disables its ocean contribution without changing the authored shader variant. Nil Clouds adds no uniforms, buffers or cloud shader code. Estimated 1440p cost including ocean reflection: 0.3–0.7 ms on a desktop GPU, unmeasured. Birds are omitted to keep attention and budget on the coastal light.

### Atmospheric light and grade

`Environment.Haze: &scene.Haze{Density: 0.0015, HeightFalloff: 0.04, SunScatter: 0.25}` replaces flat fog with a depth-reconstructed, height-dependent extinction integral and physical horizon in-scattering. Density is inverse metres; height falloff is inverse metres above sea level; sun scatter controls the forward lobe. The browser supplies these defaults. Nil leaves existing fog unchanged. Balanced retains height haze; survival uses existing fog density, or haze density as a cheap flat fallback.

`scene.GodRays{Intensity: 0.18, Decay: 0.96, Density: 0.9, Samples: 32}` adds radial light shafts on WebGL2 and WebGPU. With `Sky.Mode: "physical"` they come from the sky's sun and take its colour; with any other sky, or none, they come from the first directional light and take its colour and intensity. They have opaque depth occlusion and stronger scattering at low sun. The half-resolution pass uses 8–64 samples (default 32); balanced caps it at 12 samples and quarter resolution. Survival removes shafts and releases their target. Below-horizon or behind-eye sunlight contributes zero. Haze and shafts share a composite before bloom.

Use `scene.Tonemap{Mode: scene.TonemapAgX, Exposure: 0.7}` for a fitted AgX log-exposure sigmoid with a toe, shoulder and highlight desaturation, followed by one sRGB transfer. Put `scene.Grain{Intensity: 0.015}` after tonemap and before FXAA. Grain uses a fixed pixel pattern; grading and haze dither without frame seeds. Survival removes grain and retains tonemap. New Go zero fields are omitted so browser defaults apply; nil haze and absent effects preserve existing wire data and shader variants. JS can explicitly set zero intensity to disable an effect.

Use `scene.Tonemap{Mode: scene.TonemapGT, Exposure: 1.13, Contrast: 1.1}` for Uchimura's tone curve: a toe, a straight middle whose slope is `Contrast` (default 1), and a long shoulder that approaches white without clipping, so sunlit white fabric keeps its shading where the ACES fit flattens it. It runs per channel like the ACES fit, so team colours keep their hue, and it writes the exact sRGB encode with a fixed one-code dither on both renderers. Measured in WebGPU captures of a daylight stadium (Apple M4 Pro) at the same mid-grey as ACES at exposure 0.8 (a sunlit grey card at code 130 against 131), it lifts sunlit white fabric from p99 228 to 247 and the p90 of its lit folds from 217 to 235, while the median chroma of turf and team colours stays at 97 to 105 percent of ACES and their hue within 1.3 degrees. Without post-processing the renderers draw it with the ACES fit.

A restrained coastal chain is GodRays, mip Bloom (`Threshold: 1.2, Strength: 0.12, Radius: 3, Scale: 0.5`), AgX, Grain and FXAA. Keeping bloom above diffuse daylight and its strength low avoids broad halos. Estimated additional 1440p desktop cost for shafts, haze and grade: 0.4–0.9 ms, unmeasured. Combined atmosphere estimates are 1.5–3.4 ms; planar geometry can dominate. Hardware frame-time and Chrome/Edge/Firefox visual acceptance remain required.

### Motion blur

`scene.MotionBlur{Quality: scene.MotionBlurMedium, Strength: 0.5, MaxBlur: 32}` blurs the frame along each pixel's
motion. Add it to `PostFX.Effects` to opt in; a scene without it pays nothing, and its code downloads only for scenes
that list it. Put it after `scene.Decals` and before `Tonemap`, `Bloom`, TAA and FXAA, so it blurs linear HDR color.
Do not make it the last effect on WebGL2 when `PostFX.MaxPixels` scales the chain below the canvas size.

The pass follows McGuire et al. (2012). It builds a velocity buffer, takes the largest velocity in each screen tile,
spreads that to the neighboring tiles, then gathers samples along the dominant velocity. Each tap is weighted by
depth and by how far its own velocity reaches, so a sharp object that moves across a blurred background keeps its
edge and a fast object does not smear over a still one in front of it.

- `Quality`: `low` (6 taps, 32 px tiles), `medium` (10 taps, 24 px, default) or `high` (16 taps, 16 px).
- `Strength`: the fraction of a frame the shutter is open, 0..1. Default 0.5, a 180 degree shutter.
- `MaxBlur`: the longest blur in pixels at 1080p, 1..128, and never more than the tile size. Default 32.

**Backends.** WebGPU and WebGL2 reproject static surfaces from depth and the previous camera transform.
Moving meshes write velocity into a separate texture, so a moving object can blur even when the camera stays
still. The pass shares this texture with TAA and can generate it on its own without jittering the camera.
WebGL2 needs `EXT_color_buffer_float`. The browser test moves a box in both directions with a fixed camera
and reads back the signed motion vectors on both backends.

**Adaptive quality.** The pass reads the active quality tier. The `survival`, `minimal` and `low` tiers skip it. The
`reduced`, `balanced` and `medium` tiers draw the `low` preset whatever `Quality` says. Adaptive post-FX suppression
removes it with the other costly effects, so list `"motionBlur"` in the `PostEffects` of each quality ladder rung that
should keep it.

**History.** The pass keeps the previous frame's view-projection. It draws nothing for the first frame, after a gap of
more than 250 ms, and after a camera cut of more than 10 world units in one frame.

### Controlling the Scene3D animation clock

Mounted Scene3D handles expose `getAnimationClock()` and
`setAnimationClock({ timeSeconds, paused })`. Use the handle registered on the
mount as `mount.__gosxScene3DHandle`, after command readiness.

```js
handle.setAnimationClock({ timeSeconds: 1.25 }); // seek and pause
handle.setAnimationClock({ timeSeconds: 0.5 });  // seek backward
handle.setAnimationClock({ timeSeconds: 0.5, paused: false }); // resume
```

Time must be a finite number from zero to 86,400 seconds. `paused` defaults to
true. Invalid arguments leave state unchanged; disposed surfaces reject writes.
The setter schedules a render and resets the wall-clock baseline, so resuming
does not include time spent paused. `getAnimationClock()` returns `timeSeconds`,
`paused`. Existing animation controls reflect this state.

This is an absolute clock for declarative motion, animation clips, spin/drift,
material programs and shader time. Reduced-motion preferences still govern
declarative movement. Stateful water/particle simulations and event-driven glTF
mixers retain their own state; exact reproduction of those requires explicit
pose/state replay. The API does not claim to rewind their simulation history.

A host can keep the native clock paused and drive it from one presentation
playhead. Wait for the scheduled render to settle before capturing its pixels.

`Walk.Grounds` adds disjoint heightfield patches without enlarging the original grid. The highest containing patch supplies the terrain height; `OutsideHeight` sets the seabed outside all patches. Without these options, the original ground still clamps at its edges. Hull collision uses the same patches, while `Walk.Surfaces` supplies visible piers and decks above them.
