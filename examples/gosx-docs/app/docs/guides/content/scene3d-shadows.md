# Scene3D shadows

A directional light can cast shadows across a large scene by splitting the
camera view into up to four cascades. Near cascades spend their texels on the
area close to the camera, far cascades cover the distance, and the renderer
blends across each seam so no line shows where one cascade hands off to the
next.

```go
scene.DirectionalLight{
    ID:             "sun",
    Direction:      scene.Vec3(-0.4, -1, -0.3),
    CastShadow:     true,
    ShadowSize:     2048, // texels per side, per cascade
    ShadowCascades: 4,    // 2..4 splits the view; 0 or 1 keeps one map
    ShadowDistance: 80,   // cascades end 80 units from the camera
    ShadowSoftness: 0.2,  // 0 is a crisp edge; larger values widen the penumbra
    ShadowBias:     0.004,
}
```

## Fields

| Field | Effect |
|---|---|
| `ShadowCascades` | 2 to 4 cascades for a directional light seen through a perspective camera. Spot lights and orthographic cameras always use one map. |
| `ShadowDistance` | How far from the camera the cascades reach, in world units. Zero uses the camera's far plane. Set it to the size of the play area: a 1,000-unit far plane with no limit spreads four cascades thinly. Shadows fade out over the last part of this distance. |
| `ShadowSize` | Texels per side of each cascade, 256 to 4096; unset means 256. `Props.ShadowMaxPixels` caps the total across all of a light's cascades. |
| `ShadowSoftness` | 0 gives a crisp, filtered edge. Above 0, both backends search for blockers and widen the filter with the distance between caster and receiver (percentage-closer soft shadows), so contact points stay sharp. |
| `ShadowBias` | Depth offset that prevents surface acne; unset means 0.005 for a directional light and 0.00002 for a spot or point light, whose shadow depth is perspective, and `scene.Zero` turns it off. Raise it if lit surfaces show stripes; lower it if shadows detach from their casters. Tune it with one shadow map: each cascade scales it to its own texel size, so the same value works at any `ShadowCascades` and `ShadowDistance`. A negative value pulls the comparison toward back faces; keep it small, because thin parts then shadow themselves. |

## Static shadow layer

Cascades follow the camera and reach `ShadowDistance` units. Large fixed
geometry beyond that reach, such as a stadium bowl, casts no shadow into the
play area, and a cascade that included it would spend its texels on geometry
that never moves. Mark that geometry instead:

```go
scene.Mesh{ID: "bowl", Geometry: bowl, CastShadow: true, StaticShadow: true}
```

`StaticShadow` (on `scene.Mesh`, and on `scene.Model` for every mesh of the
model) moves the mesh's shadow out of the cascades and into one extra depth
layer per directional light. The layer is fitted once to the bounding box of the
marked meshes, with no dependence on the camera. It is drawn on the first frame
and again only when the light direction, the map size or a marked mesh changes
(its transform, bounds or geometry). Frames with a moving camera, or with moving
players, draw cascades only. Receivers read the layer next to the cascades and
keep the darker of the two, so a static shadow and a dynamic shadow both show.

Default and cost. The flag is off, so a scene that never sets it pays nothing.
When it is set, the layer costs one more `ShadowSize` by `ShadowSize` depth map
per directional light, the same as one cascade. In the browser it counts against
`Props.ShadowMaxPixels` as one more cascade, so the budget may lower
`ShadowSize`. The native renderer allocates a fixed 2048 by 2048 layer, about
16 MB more depth memory (48 MB to 64 MB). One layer is fast because it is drawn
rarely: the per-frame cost is one more texture read per shadowed pixel.

Limits.

- A receiver must lie inside the light-space footprint of the marked meshes'
  bounding box. Outside it the layer lights the receiver, and only the cascades
  shade it. A receiver behind the box's far plane is still shaded where a caster
  covers it.
- Spot and point lights have no static layer. A marked mesh still casts into
  their maps.
- Skinned meshes, crowds and instanced meshes ignore the flag.
- If the layer cannot be fitted (no marked mesh in the frame, or a degenerate
  box), marked meshes cast into the cascades as usual.
- Custom Selena materials that sample the cascades by hand do not read the
  layer. A marked mesh therefore casts no shadow onto such a material beyond the
  cascades' reach.
- The Canvas2D and preview renderers draw no shadows, so the flag has no effect
  there. The native headless renderer draws the layer and is the test oracle.

Telemetry. The mount reports `data-gosx-scene3d-webgpu-static-shadow-passes`
and `data-gosx-scene3d-webgl-static-shadow-passes`, the number of times the
layer was drawn, and `...-static-shadow-layers`, the number of layers held. A
steady scene keeps the pass count at 1.

## Stable edges

WebGPU fits each cascade to the bounding sphere of its slice of the view, so
turning the camera does not change the cascade's size, and it snaps the cascade
to the shadow-map texel grid. A slowly moving camera therefore moves a shadow
edge in whole texels, without crawling or shimmering. WebGL2 also snaps to the
texel grid.

## Backends

Both backends render up to two shadow-casting lights (directional or spot) with
up to four cascades each. WebGPU stores each light's cascades in one depth
texture array; WebGL2 does the same with a 2D depth array texture. Custom
Selena materials can read the same cascades; the binding and uniform layout is
documented at the top of `client/runtime/scene3d/webgpu-shadows.ts`.

On WebGPU, a frame with no shadow-casting light draws with a lit shader that
has no shadow sampling code. Software renderers such as SwiftShader run both
sides of a branch, so a scene without shadows would otherwise still pay for
them on every pixel.
