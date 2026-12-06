# Scene3D overlays

An overlay is a mesh or an instanced mesh that stays visible through nearer geometry. Use it for a ground marker
that characters stand on, a selection ring, a drop-zone outline or any mark that must not vanish under a foot, a
cloth edge or a low wall.

By default Scene3D draws every object in the opaque, alpha or additive pass and hides it behind whatever is nearer.
`DepthWrite` only controls whether an object writes depth. It cannot make an object draw over others. `Overlay`
can.

## Declare an overlay

```go
ring := scene.InstancedMesh{
    ID:       "target-ring",
    Count:    1,
    Geometry: scene.TorusGeometry{Radius: 1.2, Tube: 0.03},
    Material: scene.FlatMaterial{Color: "#00ffcc"},
    Positions: []scene.Vector3{{X: 4, Y: 0.02, Z: -2}},
    Rotations: []scene.Euler{{X: math.Pi / 2}},
    Overlay:  scene.OverlayAlways,
}
```

`Overlay` is a field of `scene.Mesh`, `scene.InstancedMesh` and `scene.Ribbon`. `OverlayOrder` is an `int` on the same types.

| `Overlay` | Depth test | Use it for |
| --- | --- | --- |
| `""` (default) | normal | everything else |
| `scene.OverlayAlways` | off | a mark that must never be hidden |
| `scene.OverlayBias` | on, with a fixed bias toward the camera | a mark that must win against near-coplanar and slightly occluding geometry (a foot, a blade of grass, a low curb) but still hide behind a wall |

An unknown mode is dropped, and the object draws normally.

## What an overlay does

- It draws in its own phase after the opaque, alpha and additive passes and the world lines, and before points and
  post-processing. Tone mapping, bloom and the other post effects treat it like the rest of the scene, so a
  marker matches the scene's exposure. A screen-space HUD does not belong here.
- It never writes depth. Depth of field, ambient occlusion and the other depth readers see the surface beneath it.
- It keeps its material's blending. An overlay with `Opacity` below 1 or `BlendMode: scene.BlendAdditive` blends over
  everything drawn so far.
- `OverlayOrder` sorts overlays: lower values draw first, so a higher value draws on top. At a tie, meshes draw before
  instanced meshes, then in the order you declared them. `OverlayOrder` has no effect on an object whose `Overlay` is
  empty.
- `scene.OverlayBias` pulls the object toward the camera by a fixed bias (slope scale -2, constant -2000 depth-buffer
  steps) on both WebGL2 and WebGPU. The bias is not configurable.

## Limits

- A `scene.Mesh` with `scene.FlatMaterial` ignored `Overlay` in the GPU check on both backends. Use a lit material such as `scene.StandardMaterial` on meshes. An `InstancedMesh` with `FlatMaterial` works.
- Skinned meshes that the engine draws as part of a crowd batch ignore `Overlay`.
- A mesh that the runtime batches as an imported rigid cohort leaves the batch when it sets `Overlay`, and draws as an
  ordinary mesh.
- `Overlay` is not available on points, decals or water.
- Ribbons draw in their own chunk after the other overlays, whatever their `OverlayOrder`. Among ribbons, overlay ribbons draw after ordinary ones, sorted by `OverlayOrder`.
- The native Go renderer in `render/bundle` does not read `Overlay` yet. It draws the object in its normal pass.
