# Scene3D Deformable Physics

GoSX supports GPU-resident deformable cloth, thin elastoplastic shells, and volumetric 3D tetrahedral soft bodies on WebGPU via the NeDO (Neural Deformable Optimizer) + Elio physics stack.

The WebGPU deformable feature chunk (`deformable` via `data-gosx-scene3d-deformable-url`) is **content-gated and lazy-loaded**: scenes that omit `Deformables` (or disable every entry) pay zero script download or GPU overhead.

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

- `HistoryAtStepStart`: `"carry"` (default) or `"keep_scale"` keep the optimizer's gradient and step history from one substep to the next. `"clear"` or `"reset_scale"` zero the history and restart the step scale at each substep.
- `Initialization`: `"inertia-adaptive"` (default), `"inertia-velocity-only"`, or `"inertia-full"`.
- `ScaleResponse`: `"legacy"` or `"original"` (default) apply the optimizer's step-scale output as it is. `"log_reciprocal"` maps it through `-log(1+exp(c))`, so the step scale only shrinks.

With the built-in default weights the optimizer advances mostly on its history and step scale, so `"clear"` and `"log_reciprocal"` all but stop a body. Use them with an `OptimizerModel` trained for them.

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

`UsePhysicsColliders` is **opt-in and defaults to `false`**. When it is on, up to 64 shapes are packed onto the GPU, planes first and then the nearest to the deformable mesh. The shapes are the `Collider3D` values of `PhysicsWorld.Colliders` and of each mesh's `RigidBody3D`, with their rotation; trigger shapes are left out, and a body's shapes follow its mesh. A scene that declares no `Collider3D` gets shapes guessed from the bounds of its visible meshes. The record layout matches `physics.World.ExportGPUColliders` / `physics.MarshalGPUCollidersBytes`; a rotated box keeps its rotation, to about one degree, in the record's last float.

### Targets and soft bodies

`TargetObjectID` names a mesh, or a model: a model's ID selects its first part (`id/part`). Deforming instanced meshes is not supported, and The target must be drawn as solid triangles: a wireframe or line mesh cannot deform. A target that matches nothing is reported in the console after a few seconds.

A soft body is a lattice of 5 by 5 by 5 cells. A box fills its bounds; on any other closed mesh the lattice is pulled onto the surface along rays from the centre, which suits convex and star-shaped meshes. A direction with no surface, as through the hole of a torus, keeps the lattice point.

### Ocean and tearing

`OceanCoupling` couples a body to `Environment.Ocean`. Below the surface a vertex is lifted against gravity and dragged with the wave: 1 floats the body at the surface, and less than 0.5 lets it sink slowly. The sea is read once per tick at the body's centre, so a large sheet does not bend over separate waves.

`Material.FractureStretchThreshold` is the edge length over rest length at which an element tears, for example 1.5 for half again as long. A torn element pulls no more and its triangle is no longer drawn. Values of 1 or less, the default 0 included, never tear. A tear lasts until the body is rebuilt.

### Pinned vertices

On a plain `PlaneGeometry` or `BoxGeometry`, cloth and shells use a grid of 21 by 21 vertices, index `row*21+column`: on a flat grid 0 is the corner at minimum X and Z, 20 at maximum X and 420 at maximum Z; on an upright one 0 is the top left and 420 the bottom left. A soft body counts the points of its lattice. Other meshes count their own vertices.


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
