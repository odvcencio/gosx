# Scene3D ribbons

A ribbon is a tapered, fading trail drawn as a strip that always faces the
camera. Use it for the path behind a thrown ball, a projectile, a sword swing
or a vehicle. Its points change every frame through one command. The ribbon is
never created again, and its GPU buffer is rewritten in place.

A ribbon draws in the WebGL and WebGPU backends. The canvas fallback does not
draw it. The renderer ships in its own chunk, `bootstrap-feature-scene3d-ribbon.js`,
which a page fetches only when its scene declares a ribbon. Pages without
ribbons pay nothing.

## Declare a ribbon

```go
trail := scene.Ribbon{
    ID:        "ball-trail",              // updates address this; empty gets "scene-ribbon-1"
    Capacity:  8,                       // most points shown, 2..256 (default 8)
    HeadWidth: 14, TailWidth: 2,        // width at the first and the last point
    WidthMode: scene.RibbonWidthScreen, // CSS pixels at any depth; default is world units
    HeadAlpha: 0.9, TailAlpha: 0,       // alpha at the first and the last point
    Color:     "#ffd27a",
    Blend:     "additive",              // or "alpha" (default)
}
props := scene.Props{Graph: scene.NewGraph(trail /* , other nodes */)}
```

Points are in world space and run head first: point 0 is the newest. Width and
alpha change linearly from the head to the tail. A zero `HeadAlpha` means 1, so
the zero value is visible. A zero `TailAlpha` fades the tail to nothing.

Width has two units:

| `WidthMode` | Width means | Use it for |
|---|---|---|
| `RibbonWidthWorld` (default) | World units. The strip shrinks with distance. | A trail that belongs to the scene, such as a jet stream. |
| `RibbonWidthScreen` | CSS pixels. The strip keeps its width at any depth. | A trail that must stay readable behind a small, far object. |

Colors are `#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()` or `rgba()`. A color name
gives white. A ribbon ignores the transform of a parent node, because its points
are already in world space.

## Send points each frame

`RibbonTrail` keeps the last `Capacity` positions in a ring buffer and builds
the command. `Push` and `Points` do not allocate.

```go
trail := scene.NewRibbonTrail("ball-trail", 8)

func onFrame(ballPosition scene.Vector3) []scene.Command {
    trail.Push(ballPosition)
    return []scene.Command{trail.Command()} // one CommandSetRibbonPoints
}
```

Call `trail.Reset()` when the object teleports or restarts, so no segment joins
the old position to the new one. Without a ring, build the command yourself with
`scene.SetRibbonPointsCommand(id, points)`.

If you diff whole scenes with `scene.DiffScene`, a change that touches only a
ribbon's points becomes this same command. A change to its width, alpha, color
or capacity replaces the ribbon instead. The browser applies the command through
the usual `applyCommands` bridge.

## Wire format

`CommandSetRibbonPoints` is command kind `18`:

```json
{"kind": 18, "objectId": "ball-trail", "data": {"count": 8, "points": "<base64>"}}
```

`points` is the base64 of little-endian float32 `x, y, z` triples, head first.
That is 12 bytes a point: 8 points are 96 bytes, 128 base64 characters, and
about 170 bytes of JSON with the envelope. `scene.EncodeRibbonPoints`,
`scene.DecodeRibbonPoints` and `scene.DecodeRibbonPointsCommand` convert both
ways. A client ignores points beyond the ribbon's capacity, and a command for an
unknown ribbon ID changes nothing.

## How it draws

For each point the renderer writes two vertices, one on each side of the path,
offset along `cross(tangent, direction to the camera)`. A strip of N points is
2N vertices (16 bytes each: x, y, z, alpha) and 6(N-1) indices. Each ribbon owns
one vertex buffer sized for its capacity and one index buffer. A frame rewrites
the first 2N vertices in place with `bufferSubData` (WebGL) or `queue.writeBuffer`
(WebGPU). A buffer is created again only when the ribbon's capacity grows. A
frame in which neither the points nor the camera changed uploads nothing.

The strip is blended without writing depth, and it is depth-tested against the
scene, so a solid object in front hides it. Ribbons draw after the opaque and
transparent meshes and the point layers, and before post effects.

## Cost

Per frame, an 8-point ribbon costs 4 to 7 microseconds of JavaScript (base64
decode, strip build, one `bufferSubData` call and one draw call, measured against
a mock GL context), 0.02% to 0.04% of a 16.7 ms frame. Run
`node --test client/js/scene3d-ribbon.test.mts` to measure on your machine.

On a real GPU (Windows Chrome, NVIDIA GeForce RTX 5070 Ti, 1280 x 720,
`e2e/scene3d_ribbon_e2e_test.go`), applying one batch of a transform command and a
ribbon points command took a median of 0.1 to 0.2 ms, the page ran at a 10 ms
frame interval, and 120 frames of point replacement made 120 uploads and 120 draws
with no new GPU buffer after the first (3 buffers on WebGPU, 3 objects on WebGL).
These numbers do not separate the strip's GPU time, which is too small to read
from frame intervals.
