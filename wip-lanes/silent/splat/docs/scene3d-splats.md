# Scene3D Gaussian Splats

GoSX renders 3D Gaussian Splatting (`.ply`) scenes natively in `<Scene3D>` on WebGPU (compute bitonic sort + SH3 instanced splatting with MSAA and selective bloom parity) and WebGL2, with optional NeDO tetrahedral-cage soft-body deformation and EOS Microcosm server workflows.

The splat feature chunk (`scene3d-splat` -> `bootstrap-feature-scene3d-splat.js` via `data-gosx-scene3d-splat-url`) is **content-gated and lazy-loaded**: scenes with no `Splats` entries pay zero script download or GPU overhead.

## Declarative `<Scene3D>` Usage

Declare splat assets on `scene.Props.Splats` using `scene.SplatIR` and `scene.SplatDeformConfig`:

```go
scene.Props{
	Width:        960,
	Height:       600,
	Background:   "#0b0e14",
	Controls:     "orbit",
	PreferWebGPU: scene.Bool(true),
	Camera: scene.PerspectiveCamera{
		Position: scene.Vec3(0.25, 0.85, 3.3),
		FOV:      45,
		Near:     0.05,
		Far:      50,
	},
	Splats: []scene.SplatIR{
		{
			ID:                "chair",
			Src:               "/assets/chair.ply",
			FallbackPosterURL: "/demos/posters/splat-lab.webp",
			UpAxis:            "z", // "y" | "-y" | "z" | "-z"
			Deformable: &scene.SplatDeformConfig{
				Enabled:       true,
				YoungsModulus: 12000,
				PoissonRatio:  0.3,
				Density:       600,
				FloorY:        -0.9,
				GridRes:       5,
			},
		},
	},
}
```

### `scene.SplatIR` Fields

- `ID`, `Src`: unique scene node ID and `.ply` asset URL.
- `UpAxis`: coordinate convention (`"y"`, `"-y"`, `"z"`, `"-z"`). Standard Z-up datasets (`chair.ply`, `lego.ply`) use `"z"` so vertices and rotations align with Scene3D's Y-up world.
- `Opacity`: multiplies every point's opacity. Not set keeps the file's; `scene.Zero` hides the cloud.
- `Tint`: a CSS colour that multiplies every point's colour. Its alpha multiplies `Opacity`.
- `PointScale`: multiplies every point's size. Not set is `1`.
- `SHDegree` (`1..3`): the highest spherical harmonics degree that is drawn. Not set draws all that the file has; `scene.SplatSHNone` draws none, so a point has one colour from every side. Both backends draw harmonics; a paged (streamed) cloud draws at most degree `1`.
- `ClipMin`, `ClipMax`: the box of the points that are drawn, in the file's coordinates after `UpAxis` is applied and before the transform. Points outside it are not drawn.
- `X`, `Y`, `Z`, `RotationX`, `RotationY`, `RotationZ`, `ScaleX`, `ScaleY`, `ScaleZ`, `Visible`: scene transform and visibility, diffed incrementally by `scene.DiffScene` (`SetTransformCommand`) without reloading the point cloud when only transforms change.
- `ParentNode`: the ID of a group, a model or a mesh. The splat is placed relative to that node and follows its movement every frame. A name that matches nothing is reported once in the browser console.
- `FallbackPosterURL`: an image that covers the scene until the first frame that draws the splat, or until the splat is removed or hidden. It stays if the splat cannot be loaded or the browser can draw neither WebGPU nor WebGL2. Only splats that the scene mounts with show a poster.

### Live commands

`scene.CreateSplatCommand`, `scene.PatchSplatCommand`, `scene.SetTransformCommand` and `scene.CommandRemoveObject` change the splats of a mounted scene. A patch replaces the settings of a splat and keeps its placement. A setting that changes the points (`Src`, `UpAxis`, `Opacity`, `Tint`, `PointScale`, `SHDegree`, `ClipMin`, `ClipMax`, `Deformable`) loads the cloud again. A deformed body then starts from rest.

For graph-based lowering (`scene.IR`), `scene.LowerSplat(scene.SplatElementProps{ID: ..., Transform: ..., Splat: scene.IRSplatNode{...}})` lowers into `IR.Splats` / `IRNode{Kind: "splat"}`.

## Soft-Body NeDO Tetrahedral Cage & Browser Controls

When `Deformable.Enabled` is `true`, the runtime builds a compact tetrahedral cage around the Gaussian cloud (`GridRes` clamped to `3..8`, defaulting to `5`) and steps Neo-Hookean elastic deformation in real time.

- `YoungsModulus`: stiffness. A higher value deforms less.
- `PoissonRatio` (`0..0.499`, default `0.3`): how much the body keeps its volume. Not set uses the default; `scene.Zero` asks for `0`.
- `Density` (default `1000`): weight. A heavier body moves less for the same poke and sags more under its own weight. A poke moves a body lighter than `500` as it would one of `500`.
- `FloorY`: the floor that the cage rests and bounces on.

Browser hosts expose `window.__gosx_scene3d_splat_api` (keyed by scene element ID, e.g. `"splat-lab-scene"`):

- `poke(sceneId, splatId?, opts?)`: apply a localized impulse (`{ point, impulse, radius }`).
- `handleCanvasClick(sceneId, pointerEvent, canvas)`: ray-pick the tetrahedral cage and poke at the hit point.
- `bounceFloor(sceneId, splatId?)`: trigger a floor-bounce impulse against `FloorY`.
- `setYoungsModulus(sceneId, value)` or `(sceneId, splatId, value)`: tune cage stiffness at runtime.
- `reset(sceneId, splatId?)`: restore rest positions, orientations, and scales.
- `setSource(sceneId, splatId, src, upAxis?)`: hot-swap a splat `.ply` source while preserving scene controls.
- `getStatus(sceneId)`: inspect active backend (`webgpu` / `webgl2` / `microcosm-http`), splat count, cage vertex/tet counts, `youngsModulus`, `animating`, and `lastRenderMS`.

### Zero-JS Declarative Control Scopes (`data-gosx-scene3d-control-scope`)

Games and apps need no custom JavaScript to bind UI controls: wrap `<Scene3D />` in a container with `data-gosx-scene3d-control-scope` and attach `data-poke-splat="<id>"`, `data-bounce-floor="true"`, `data-reset-splat="<id>"`, `data-youngs-modulus`, `data-youngs-readout`, `data-splat-generate` (form), or telemetry slots (`data-splat-status`, `data-splat-backend`, `data-splat-count`, `data-splat-cage`, `data-splat-job-status`). The lazy-loaded `scene3d-splat` runtime binds these controls automatically.

## Multiplayer Replication (`hub/scene3d`)

`hub/scene3d/splat_sync.go` provides CRDT replication and compact state messages for shared rooms:

- `(*scene3d.Doc).ApplySplatDiff(previous, next, message)` & `ExtractSplatSnapshots()`
- `SplatImpulseEvent` (`EncodeSplatImpulse` / `DecodeSplatImpulse`) + `SplatEventQueue` for tick-ordered impulse deduplication
- `SplatCageKeyframe` (`EncodeSplatCageKeyframe` / `DecodeSplatCageKeyframe`) for periodic cage synchronization

## Serving `.ply` Assets, Async Generation & SSR Posters (`server`)

`server.NewMicrocosmSplatHandler(server.MicrocosmSplatHandlerConfig{...})` serves static splat assets and optional EOS Microcosm workflows:

- `GET /assets/<file>.ply`: streams `.ply` / `.splat` / `.spz` files from `AssetDir` with SHA-256 `ETag` caching (`cachedSplatETag`).
- `POST /jobs` & `GET /jobs/<id>`: runs `MicrocosmEndpoint` or `EOSBinary` (`GOSX_EOS_BIN` + `eos microcosm generate --prompt ... --output ...`), or resolves matching local assets offline (`AssetDir`).
- `GET /health`, `POST /poster`, `POST /render`: proxies health probes, camera-specified PNG posters, and remote renders when a `MicrocosmEndpoint` is configured.
- `server.RenderMicrocosmPosterFromPLY(...)` & `server.FetchMicrocosmPoster(...)`: generate content-addressed PNG fallback posters during server rendering or asset preparation.

See the interactive [`/demos/splat-lab`](/demos/splat-lab) demo (`examples/gosx-docs/app/demos/splat-lab`) for a complete game-ready wiring example.
