# Scene3D Deformable Physics

GoSX supports GPU-resident deformable cloth, thin elastoplastic shells, and volumetric 3D tetrahedral soft bodies on WebGPU via the NeDO (Neural Deformable Optimizer) + Elio physics stack.

The WebGPU deformable feature chunk (`deformable`, listed in `data-gosx-scene3d-files-url` on the scene script tag) is **content-gated and lazy-loaded**: scenes that omit `Deformables` (or disable every entry) pay zero script download or GPU overhead.

## Declarative `<Scene3D>` Usage

Attach deformable simulation to any target scene object by setting `Deformables` on `scene.Props`:

```go
scene.Props{
	Environment: scene.Environment{
		ToneMapping: "agx", // linear | aces | reinhard | filmic | agx | gt
		Exposure:    1.15,
	},
	Deformables: []scene.Deformable{
		{
			ID:                  "hero-cape-sim",
			TargetObjectID:      "hero-cape",
			Kind:                scene.DeformableCloth, // cloth | softbody | shell
			UsePhysicsColliders: true,                // opt-in (defaults to false)
			WindCoupling:        0.85,
			PinnedVertices:      []int{0, 20},
			Material: scene.DeformableMaterial{
				Density:          220,
				Mu:               1200,
				Lambda:           1800,
				Thickness:        0.002,
				BendingStiffness: 0.032,
				Friction:         0.45,
				Damping:          0.02,
			},
			Solver: scene.DeformableSolverConfig{
				OptimizerModel:     "/models/eos-nedo-v4-96-q8.mll",
				Substeps:           1,
				Iterations:         4,
				CollisionMode:      scene.DeformableCollisionDAT,
				HistoryAtStepStart: "carry",            // carry | clear | keep_scale | reset_scale
				Initialization:     "inertia-adaptive", // inertia-adaptive | inertia-velocity-only | inertia-full
				ScaleResponse:      "legacy",           // legacy | original | log_reciprocal
				TierIterations: map[string]int{
					"low": 2, "medium": 5, "high": 10, "ultra": 20,
				},
			},
		},
	},
}
```

### Bone Pins on a Skinned Body

To attach cloth corners to a moving character, set `SkinnedBodyID` and add `BonePins`. This example pins the two top corners of a draped cape to the left and right shoulder bones.

```go
cape := scene.Deformable{
	ID:             "hero-cape-sim",
	TargetObjectID: "hero-cape",
	Kind:           scene.DeformableCloth,
	SkinnedBodyID:  "hero-body",
	BonePins: []scene.DeformableBonePin{
		{Vertex: 0, Joint: 7, Bind: [3]float64{-0.28, 1.42, 0.02}},
		{Vertex: 20, Joint: 12, Bind: [3]float64{0.28, 1.42, 0.02}},
	},
}
```

- `Vertex` is the zero based index into the original indexed cloth mesh.
- `Joint` is the zero based index into the glTF skin joint palette. The index matches the column-major palette index used for skinning. Palette indices and glTF node indices belong to separate numbering spaces.
- `Bind` is the bind-pose point in the skinned model's local frame. On each stepped frame the host CPU transforms `Bind` by that joint's live skin matrix and then by the actor's model matrix. The skin matrix already includes the joint inverse bind matrix and the host applies that inclusion once.
- The host uploads the resulting pin targets once per stepped render frame. The GPU solver enforces those targets during simulation. No GPU readback is involved.
- `SkinnedBodyID` is the exact skinned primitive object ID, or the hydrated model root for single skin models. Use the exact primitive when a model contains multiple skins. The pin then follows the intended mesh.
- Bone pins may coexist with `PinnedVertices`. A vertex listed in both follows its bone pin.
- When the skinned body or its live skin is unavailable, each bone-pinned vertex stays held at its last resolved position. This handling applies to supported WebGPU Scene3D deformable simulation.
- Pausing or setting the deformable time scale to `0` stops stepping entirely. Bone pins stay in place until simulation resumes. All unpinned vertices remain simulated during stepped frames.

### Runtime Controls (`scene.Surface`)

Update deformable time scaling and wind impulses on a mounted WebGPU surface without rebuilding pipelines:

- `(*scene.Surface).SetDeformableTimeScale(scale float64) error` — scales simulation `dt` in `[0, 4]` (`0` freezes deformable stepping while paused).
- `(*scene.Surface).SetDeformableWind(x, y, z float64) error` — sets an additive world-space wind impulse vector (m/s) combined with `Environment.Wind` according to `WindCoupling`.

### Serve an Eos optimizer model

The [Scene3D Deformables demo](https://gosx.m31labs.dev/demos/deformable) defaults
to `eos-nedo-v4-96-q8.mll` (677 KB default), a 96-wide checkpoint trained by
the Eos Go/CUDA trainer and served as a Q8 MLL file. It also offers the
compact 32-wide `eos-nedo-v4-32-q8.mll` (93 KB). Both checkpoints can be
selected explicitly with `?model=`. All served MLL files are loaded by the
native Scene3D WebGPU host.

For your own app, copy the model into `public/models/nedo/` and set
`Solver.OptimizerModel` to its URL. The browser fetches it only when a WebGPU
deformable requests it. The solver uses built-in weights if the URL is omitted
or loading fails. The runtime also accepts compatible Eos NeDO v4 checkpoints
in EOS `.mll` or `.safetensors` format. Set `Solver.WaitForOptimizer`
to `true` to hold solver stepping while a fetchable model loads. Rendering and
controls continue during that wait. The built-in fallback starts after eight
seconds or after a fetch or apply failure. A late successful model can still
take over. Leave the setting at its default `false` value to start simulating
at once. The deformables demo opts in and preloads the selected checkpoint.

NeDO v4 is curvature-preconditioned. Its `diag_h` input is the per-vertex
diagonal Hessian computed after the energy gradients and before the optimizer
step in each iteration. The v4 architecture combines a 4-layer Laplacian
aggregation with global context and edge-weighted aggregation, a local scale
head, and a residual skip connection. In Go,
`render/compute.DeformableCurvatureKernels` (`RecordDiagH`) computes that
preconditioner into `NeDOBindingSet.DiagH`; `render/compute.DeformablePass`
runs `RecordDiagH` after `RecordGradients` and before the optimizer step
when the kernel implements the interface and the `DiagH` buffer is present.

### Solver Policy Enums

`scene.DeformableSolverConfig` validates canonical policy fields in `scene/schema`:

- `HistoryAtStepStart`: `"carry"` (default), `"clear"`, `"keep_scale"`, or `"reset_scale"`.
- `Initialization`: `"inertia-adaptive"` (default), `"inertia-velocity-only"`, or `"inertia-full"`.
- `ScaleResponse`: `"legacy"` (default), `"original"`, or `"log_reciprocal"`.

### Zero-Readback `RoleVertex` Bus & Surface Look-Dev

All deformable simulation buffers stay on the GPU with zero CPU readback, integrated with `render/compute.DeformablePass` and `render/bundle`:

- `positions` (`location(0)`, `float32x3`) — deformed world-space vertex positions, shared with shadow-map passes and the main PBR pass.
- `normals` (`location(1)`, `float32x3`) — recomputed area-weighted smooth vertex normals.
- `uvs` (`location(2)`, `float32x2`) — rest-space surface coordinates for screen-space anti-aliased weave/nap normals.
- `strainAO` (`location(3)`, `float32x4`) — `(compression, stretch, creaseAO, bendEnergy)` driving micro-wrinkles, fold interreflection, and work-hardened crease highlights.
- `prevPositions` — previous-frame positions driving per-vertex motion vectors.

The built-in `WGSL_DEFORMABLE_CLOTH_SURFACE` shader adapts to material properties:

- **Fabric / Velvet / Silk / Wool**: Estevez-Kulla Charlie sheen, two-sided satin lining, screen-space `duv`-filtered weave/nap normals, and contact-hardening PCSS shadows.
- **Metallic Elastoplastic Shell** (`kind: "shell"` or metalness >= 0.5): brushed metallic specular, clearcoat, and crease highlights along plastic yield ridges.
- **Optical Translucent Gel** (transmission >= 0.1 or low-roughness `softbody`): Beer-Lambert thickness absorption, backlit scatter, and dual-lobe clearcoat reflections.

### Analytical & DAT Colliders

`UsePhysicsColliders` is **opt-in and defaults to `false`**. When enabled (`UsePhysicsColliders: true`), active collidable shapes (`planes` first, then non-plane spheres/capsules/boxes sorted nearest to the deformable mesh center, up to 64 records) are packed onto the GPU alongside `physics.World.ExportGPUColliders` / `physics.MarshalGPUCollidersBytes`.


At each substep GoSX recovers overlap with the current analytical colliders
before it clips the inertial update. DAT uses the recovered anchor while
velocity and energy evaluation retain their original inputs. For translating
spheres and capsules the Scene3D host also supplies the previous pose by
object ID. The first substep searches the full relative segment for contact,
including crossings where both endpoint poses are clear. Rotating or
resizing colliders still use end-pose recovery. This path does not perform
swept mesh self-contact.

### Deformable Gaussian Splats (`scene.SplatDeformConfig`)

When rendering 3D Gaussian Splatting assets via `scene.Props.Splats`, enable real-time soft-body deformation with `SplatDeformConfig{Enabled: true, YoungsModulus: 12000, PoissonRatio: 0.3, Density: 600, FloorY: -0.9, GridRes: 5}`. The browser builds a compact tetrahedral cage around the cloud and deforms Gaussian means, rotations, and scales cleanly on interactive poke, floor-bounce, or canvas clicks. See [Scene3D Gaussian splats](scene3d-splats.md) and the live [`/demos/splat-lab`](/demos/splat-lab) demo.
