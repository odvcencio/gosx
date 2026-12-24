# Selena materials in Scene3D

Selena is the shader language for custom Scene3D looks. You write a material
once in a `.sel` file; the Selena compiler emits WGSL for WebGPU, GLSL ES 3.00
for WebGL2, and a binding layout the renderers wire uniforms and textures
from. This page covers the two ways to get a compiled material into a scene,
surface materials that the standard lighting shades, and how a full Selena
material reads the scene's lights, shadows and fog.

A Selena material is one of two kinds:

| Kind | Source | Lighting |
|---|---|---|
| Surface material | `surface(geo) -> Surface` | The renderer's standard lighting, exactly as for a `StandardMaterial`: every light, shadows, image-based lighting, fog, exposure and tone mapping. Start here for a custom look on lit geometry. |
| Full material | `surface(geo) -> color` | The material's own; it replaces the whole shader. Use it for unlit effects and stylized lighting. |

## Using Elio and Selena on the same mesh

On WebGPU, an animated skinned mesh can use an ordinary Selena mesh material.
The Elio skinning pass writes positions, normals and tangents into one GPU
buffer. Scene3D binds the requested regions to the vertex locations declared
by the material. UVs and custom attributes, such as a per-vertex color, come
from the original geometry. A position-only shader binds just the transformed
positions. The material can also request a normal or tangent at a different
location without copying the computed geometry back to the CPU.

Water uses a different interface. The pool demo binds the running water
system's height field and caustics to material inputs such as
`gosx:water:water-main:state` and `gosx:water:water-main:caustics`.
The spectral ocean consumes the displacement, slope and foam textures from
its Elio pass graph in the dedicated ocean renderer. Those graph exports are
internal to that renderer.

On WebGPU, the graph reuses texture views for each bound mip level. Passes
also reuse bind groups when the graph returns to a previous arrangement of
swapped resources. Views and bind groups are rebuilt with the graph when its
resources change size.

## Compile at build time, load without the compiler

Browser code should load Selena materials from artifact files. An artifact
file (`rock.sel.json` next to `rock.sel`) holds the binding layout and the
shaders for every material in the source, the source's SHA-256, and the Selena
version that wrote it. Loading one links no compiler, so a js/wasm build stays
small: a test program that imports `scene` measures 4.10 MB raw (0.85 MB
brotli) with an artifact loaded, against 20.5 MB raw (3.62 MB brotli) when it
calls `CompileSelenaMaterial` (go1.26, GOOS=js GOARCH=wasm).

1. Put the source in a Go package directory, for example `materials/rock.sel`.
2. Run `gosx build`, or `gosx selena build`. Either writes
   `materials/rock.sel.json`. `gosx build` runs this step before it compiles Go.
3. Embed the artifact and build the material:

```go
package materials

import (
	_ "embed"

	"m31labs.dev/gosx/scene"
)

//go:embed rock.sel.json
var rockArtifact []byte

func Rock() (scene.CustomMaterial, error) {
	file, err := scene.DecodeSelenaArtifact(rockArtifact)
	if err != nil {
		return scene.CustomMaterial{}, err
	}
	material, _, err := scene.MaterialFromSelenaArtifact(file, scene.SelenaMaterialOptions{
		Material: "Rock", // empty selects the last material in the file
		Uniforms: map[string]any{"albedo": []float64{0.5, 0.45, 0.4}},
	})
	return material, err
}
```

`scene.SelenaBundleFromArtifact(file, opts...)` returns several named
materials from one file, like `CompileSelenaBundle`.

4. Commit the `.sel.json` files, and run `gosx selena check` in CI. It fails
   when an artifact is missing, when its source changed, when it was built with
   options other than the config's, or when the linked compiler no longer emits
   the same layout and shaders. A Go test can run the same check:

```go
func TestSelenaArtifacts(t *testing.T) {
	if err := selenabuild.Check(".", selenabuild.Options{Modules: []string{"lighting"}}); err != nil {
		t.Fatal(err)
	}
}
```

`selenabuild` (`m31labs.dev/gosx/scene/selenabuild`) links the compiler; import
it only from tools and tests.

### Configuration

`build.selena` in `gosx.config.json` controls the step:

```json
{
  "build": {
    "selena": {
      "targets": ["wgsl", "gles"],
      "modules": ["lighting"],
      "specularMRT": false
    }
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `targets` | `["wgsl", "gles"]` | Shader targets to emit. Add `"glsl"` (WebGL 1) or `"metal"` to ship them. |
| `modules` | none | Selena material library modules linked into every source, such as `"lighting"` or `"brdf"`. An unused module changes nothing. |
| `specularMRT` | `false` | Adds the color/specular fragment variant for selective bloom. A material that asks for `SpecularMRT` needs it. |
| `disabled` | `false` | Skips the step in `gosx build`; `gosx selena check` still runs. |

The step finds every `.sel` file under the project, except in directories Go
ignores (names starting with `.` or `_`, and `testdata`), `vendor`,
`node_modules`, `dist`, and nested Go modules. A file that declares only
functions is a library and gets no artifact.

The Selena CLI writes the same files: `selena artifact -targets wgsl,gles
-modules lighting materials/rock.sel`, and `selena artifact -check` checks one.

## Compile at run time

Native and server code can still compile source directly:

```go
material, layout, err := scene.CompileSelenaMaterial(source, scene.SelenaMaterialOptions{
	Modules: []string{"lighting"},
})
```

`CompileSelenaMaterial`, `CompileSelenaBundle`, `CompileSelenaPoints`,
`CompileSelenaParticleRender` and `CompileSelenaPost` are not part of js/wasm
builds, because they link the Selena parser, the tree-sitter runtime and the
emitters. A browser build that must compile at run time can opt back in with
`-tags gosx_selena_compiler`. The artifact path and run-time compilation give
equal materials for equal source and options; `scene` tests check that.

## Surface materials

A surface material returns a typed `Surface` record instead of a color. Both
renderers splice it into their standard PBR shader in place of the
StandardMaterial's map and factor reads. Both then use the same lighting code.
The browser regression compares a surface material with an equivalent
StandardMaterial on both backends.

On WebGPU, Scene3D resolves each surface material's uniform parameters once
per rendered frame. It uploads the first set of values, then writes only a
span of the buffer that covers the values that changed. Parameters driven by
the scene clock still update as the scene advances.

```selena
material WetRock {
    param albedo : texture2d
    param wet : float = 0.0

    surface(geo) -> Surface {
        let s = pbr(sample(albedo, geo.uv).rgb, 0.85, 0.0)
        return withRoughness(s, mix(s.roughness, 0.2, wet))
    }
}
```

```go
material, _, err := scene.MaterialFromSelenaArtifact(file, scene.SelenaMaterialOptions{
	Uniforms: map[string]any{
		"albedo": scene.SelenaTexture{URL: "/rock.png", ColorSpace: scene.TextureColorSpaceSRGB},
		"wet":    0.3,
	},
})
```

`pbr(baseColor, roughness, metallic)` builds the record. `withBaseColor`,
`withAlpha`, `withNormal`, `withRoughness`, `withMetallic`, `withOcclusion`,
`withEmissive`, `withSheen`, `withTransmission` and `withClearcoat(s, amount,
roughness)` replace fields; `mixSurface(a, b, t)` blends two records; `s.field`
reads one. Selena's
[interop page](https://github.com/M31-Labs/selena/blob/main/docs/standard-material-interop.md)
lists every field and rule.

| `geo` field | Meaning |
|---|---|
| `geo.worldPos`, `geo.worldNormal` | World position and the unit geometric normal. |
| `geo.uv` | First UV set. |
| `geo.tangent`, `geo.bitangent` | Mesh tangent frame, not normalized; zero when the mesh has no tangents. |
| `geo.viewDir` | Unit vector toward the camera. |
| `geo.color` | Instance or vertex color. The renderer multiplies the base color by its rgb unless the hook reads `geo.color`; a hook that reads it owns the instance color. |

Textures:

- Bind each `texture2d` param with a `scene.SelenaTexture` in `Uniforms`. Set
  `ColorSpace: scene.TextureColorSpaceSRGB` for color images (base color,
  emissive); data maps (normal, roughness, occlusion, height, masks) keep the
  linear default. A plain URL string also works and samples as linear data.
- Textures repeat (REPEAT wrap), so tiling and triplanar projection work.
- A surface material samples at most six textures. The renderers bind them in
  the six standard material map slots, so they cost no extra texture units.

`opts.Standard` still supplies the state the record does not: blend mode,
alpha cutoff, opacity, IOR and specular factors, rim light, wireframe, detail
layers and the lobe maps (`SheenColorMap`, `ClearcoatNormalMap`, ...). Its
`Clearcoat`, `ClearcoatRoughness`, `Sheen`, `Transmission`, `Emissive` and
`EmissiveColor` apply where the record leaves that field at zero (roughness of
the coat: at 0.03); a value the material gives wins. `Color`, `Roughness` and
`Metalness` are always written by the record, so here they only describe what
draws when the surface shader cannot, and the color of wireframe lines.

Some settings are errors: the standard maps (`Texture`, `NormalMap`, ...; use
`texture2d` params), `NormalScale`, `OcclusionStrength` and `ParallaxScale`,
which scale those maps, and a name in `Uniforms` that the material does not
declare.

A surface whose record transmits (`withTransmission`) shows the opaque scene
behind it.

### Adding code to a compiled surface

`scene.SelenaSurfaceV3Options.Hooks` adds shader code without editing the
`.sel` source. A key may end in `.glsl` or `.wgsl`; a bare key goes to both, so
its code must be valid in both languages.

| Key | Code | It can use |
|---|---|---|
| `fragOverrides`, `fragDecls` | module declarations | |
| `fragDerivatives`, `fragMaterialBegin` | statements before the surface runs | `geo` |
| `fragMaterialEnd`, `fragNormalBegin`, `fragNormalEnd`, `fragSurfaceOverride` | statements after it, in this order | `s`, the record; `geo` |
| `vertOverrides`, `vertDecls` | vertex declarations | |
| `vertDisplace` | statements that move the vertex (not with `Displace`) | `gosxPos`, `gosxNorm`, `gosxUV`, `time` |

```go
Hooks: map[string]string{
	"fragSurfaceOverride.glsl": "s.baseColor = mix(s.baseColor, vec3(0.0, 1.0, 0.0), 0.5);",
	"fragSurfaceOverride.wgsl": "s.baseColor = mix(s.baseColor, vec3<f32>(0.0, 1.0, 0.0), 0.5);",
},
```

## Hand-written hooks on CustomMaterial

Without Selena, `scene.CustomMaterial` takes a vertex and a fragment hook for
each backend. Give a function body, or the whole function under its name.

| Field | Function |
|---|---|
| `VertexGLSL` | `void gosxApplyCustomVertex(inout vec3 position, inout vec3 normal, inout vec2 uv)` |
| `FragmentGLSL` | `void gosxApplyCustomFragment(inout vec3 color, inout float opacity, vec3 normal, vec3 worldPosition, vec2 uv)` |
| `VertexWGSL` | `fn gosxApplyCustomVertex(position: ptr<function, vec3f>, normal: ptr<function, vec3f>, uv: ptr<function, vec2f>)` |
| `FragmentWGSL` | `fn gosxApplyCustomFragment(color: ptr<function, vec3f>, opacity: ptr<function, f32>, normal: vec3f, worldPosition: vec3f, uv: vec2f)` |

In a body, `position`, `normal`, `uv`, `color` and `opacity` are variables in
both languages. Each entry of `Uniforms` is a variable of its own name: a number
is a float, a list of 2, 3 or 4 numbers is a vector. Detail layers and lobe maps
still apply. A WGSL hook that does not compile draws the standard material and
logs one warning. Hooks draw on `scene.Mesh`, not on instanced meshes.

Limits today:

- Meshes, models, skinned meshes and instanced meshes draw surface materials
  on both renderers.
- An instanced mesh also draws a full mesh shader on both renderers. Each
  `instance` attribute reads the `InstancedMesh.Attributes` stream of the same
  name, and `instance instanceColor : vec4` reads `Colors`. A geometry's custom
  streams bind by name too. A batch that lacks a declared stream draws with the
  standard shader on WebGPU and is skipped on WebGL2, with a console warning.
- WebGL2 binds the occlusion slot (the sixth texture) only where the context
  supports half-float image-based lighting, which every desktop GPU does.
- Surface materials support native vertex displacement:
  `vertex(geo) -> vec3` or `vertex(geo) -> Displace`, with
  `displace(pos, norm)` using `geo.position`, `geo.normal`, `geo.uv` and
  `geo.time`. Authoring vertex displacement promotes the material to
  `selena.surface.v2` even when only displacement is authored.
- Shadows follow the material: the shadow passes run its vertex displacement,
  and its surface alpha cuts the shadow where the material discards. On WebGL2 a
  `CustomMaterial.VertexGLSL` hook moves the shadow too, for meshes without
  skinning, morphing or instancing.
- `selena.surface.v2` adds expanded PBR lobes plus `surface` and `cinema`
  material-library helpers, including `mlIridescentCoat`,
  `mlAnisotropicMetal`, `mlVelvetSheen`, `mlStylizedBands`, `mlWaveDisplace`,
  `mlWaveDisplaceNormal`, `mlLUTStripSlice0UV`, `mlLUTStripSlice1UV`,
  `mlLUTStripMix` and `mlChromaticOffset`.
- Uniform parameters support typed `int`, `uint` and `bool` scalars and
  arrays; uniform arrays widen to a 16-byte `vec4` WGSL stride.
- Remaining limits: early `return` is unsupported, and the WebGL 1 and Metal
  targets report compile-time errors.

### Metal target contract and probe status

The pinned Selena compiler version used by GoSX recognizes `metal` as a target,
but does **not** emit surface materials for it. A surface material build returns
`surface material %q: the metal target has no surface hook; emit wgsl or gles`;
`selenabuild.SelenaMetalTargetCapability` exposes this explicitly as target
available with surface-material status `unsupported`. This is a compiler
contract, not an adapter probe result, and the target must not be described as
supporting surface shaders just because Metal is listed in `targets`.

For a future Metal backend, preserve the Selena surface ABI: surface parameters
are read from material params buffer 2. Surface ABI v1 contains 11 fields and
v2 contains 19 fields. Metal clip-space depth uses the `[0,1]` range (unlike
OpenGL's `[-1,1]` convention). These are backend integration requirements;
they do not imply the pinned Selena Metal surface emitter exists today.

The desktop WebGPU parity API distinguishes synthetic expected baselines
(`synthetic-expected`), a Metal-shaped baseline with no device measurement
(`synthetic-unprobed`), and actual probe output (`probed`).
`enginehost.MetalBackendCapabilities(nil)` intentionally returns the
`synthetic-unprobed` status, including on non-Metal hosts, and does not prove
Metal availability. A native implementation can provide `MetalBackendProbe`;
only that measurement should be reported as probed. Headless repeatability runs
record GOOS/GOARCH, but re-executing the same test binary is not evidence of
cross-architecture determinism.

### GPU-driven instances on WebGPU

Set `GPUDriven: &scene.GPUDriven{Occlusion: true}` on `scene.Props` to enable
GPU frustum and hierarchical depth culling. Eligible `scene.InstancedMesh`
batches write depth in the opaque pass and use the same Selena surface,
textures and per-instance colors as the classic draw. Elio's culling kernels
produce the visible-instance list and the indirect draw arguments. Each
surface retains its own parameter bindings while the vertex shader reads the
visible instances from GPU storage.

If the device cannot build a surface's indirect pipeline, Scene3D draws that
batch with its classic surface pipeline. Other eligible batches can still use
GPU-driven instancing.

To compare the two paths in Scene3D Bench, append these query parameters to
`/demos/scene3d-bench`. Both workloads apply the same mipmapped StoneBands
material to the same city geometry.

- `?workload=gpu-driven&materials=stone&resolution=1080p&backend=webgpu`
- `?workload=instanced-classic&materials=stone&resolution=1080p&backend=webgpu`

On the Scene3D mount, `data-gosx-scene3d-webgpu-gpu-driven-active` identifies
active GPU-driven draws. The `-meshes`, `-instances` and `-camera-visible`
attributes with the same prefix report the owned batches, candidate instances
and most recent visible-instance readback during profiling. The readback is off
by default, so `-camera-visible` stays at 0 until you run
`window.__gosx_scene3d_gpu_driven_readback = true` in the browser console.
`-dispatches` counts the camera culls, shadow culls and depth-pyramid
dispatches issued by the instancing host in that frame. Each depth-pyramid
dispatch writes up to four levels, including when it reads the depth
attachment to start the pyramid.

### Authoring helpers

Link the Selena `surface` module (`"modules": ["surface"]` in
`build.selena`, or `SelenaMaterialOptions.Modules`) for the helpers a
sculpted-asset game needs:

| Need | Helpers |
|---|---|
| A UV-mapped PBR texture set (base color, normal map, glTF ORM map) | `mlPBRSet`, `mlSurfaceFromSet`, `mlUnpackNormal`, `mlTangentToWorld` |
| Seamless projection for sculpts without clean UVs | `mlTriplanar`, `mlTriplanarNormal`, `mlTriplanarSet`, `mlTriplanarWeights` |
| Rock, moss and sand layers | `mlSlopeMask`, `mlHeightMask`, `mlHeightBlend`, `mlLayer` |
| Detail normals | `mlBlendNormalsRNM`, `mlBlendNormalsUDN`, `mlDetailNormal`, `mlDetailWorldNormal` |

The module reference is Selena's
[material-library/surface.md](https://github.com/M31-Labs/selena/blob/main/docs/material-library/surface.md).

Newer helpers in those modules:

- `effects` module: `mlShockwaveOffset` for an expanding shockwave
  distortion offset, `mlScanlineMask` for a scanline mask, `mlEnergyPulse`
  for a time-pulsed energy falloff, and `mlFresnelRim` for a view-dependent
  fresnel rim term.
- `surface` module: `mlTriplanarWeights` for triplanar blend weights,
  `mlParallaxOffset` for a height-based parallax UV offset,
  `mlHeightBlend` for height-weighted layer blending, and
  `mlIridescentClearcoat` for an iridescent clearcoat term.

Hex colors are accepted wherever a `vec3`/`vec4` color uniform is written:
`bindings.ParseHexColor` parses `#rgb`, `#rgba`, `#rrggbb` and `#rrggbbaa`
into normalized components, and `VisualLook.Lerp` lerps look colors written
in any of those four forms, expanding the short forms and interpolating
alpha where the form carries it.

### Procedural stone bands

A broad world-space pattern lines up across seams between meshes. Use it to
vary base color and roughness together. The surface still takes the scene's
lighting, shadows and probes. This treatment is inspired by the
[GLSL Studies layered stone gallery](https://github.com/gokayfem/glsl-studies#sculpt-studies).

```selena
material StoneBands {
    param lightLayer : color = rgb(0.58, 0.40, 0.25)
    param darkLayer : color = rgb(0.22, 0.13, 0.07)
    param frequency : float = 3.0

    surface(geo) -> Surface {
        let p = geo.worldPos
        let bed = p.y + 0.18 * sin(p.x * 0.8) + 0.10 * sin(p.z * 1.3)
        let blend = 0.5 + 0.5 * sin(bed * frequency)
        return pbr(mix(darkLayer, lightLayer, blend), mix(0.89, 0.67, blend), 0.0)
    }
}
```

Keep the main bands broad enough to resolve from the farthest intended
camera. Put fine pores and scratches in a mipmapped normal or roughness
texture. Generated terrain or sculpt fields can supply those maps, and
Selena can sample the maps through its standard texture slots.

### Example: a sculpted rock

A boulder sculpted in Blender and exported as glTF rarely has clean UVs. This
material projects a rock texture set triplanar, adds a finer detail normal,
grows moss on upward faces into the cracks first, blends sand around the base
and darkens a wet band at the water line. It uses all six texture slots and
reads 21 texels per pixel.

```selena
material SculptedRock {
    param rockAlbedo : texture2d
    param rockNormal : texture2d
    param rockORM    : texture2d
    param mossAlbedo : texture2d
    param mossNormal : texture2d
    param sandAlbedo : texture2d
    param scale      : float = 0.5
    param mossCover  : float = 0.6
    param sandLine   : float = 0.4
    param waterLine  : float = 0.0

    surface(geo) -> Surface {
        let n = normalize(geo.worldNormal)
        let rockOrm = mlTriplanar(rockORM, geo.worldPos, n, scale, 4.0)
        let rockN = mlTriplanarNormal(rockNormal, geo.worldPos, n, scale, 4.0, 1.0)
        let detailN = mlTriplanarNormal(rockNormal, geo.worldPos, n, scale * 6.0, 4.0, 0.5)
        let rock = mlSurfaceFromSet(mlTriplanar(rockAlbedo, geo.worldPos, n, scale, 4.0), mlDetailWorldNormal(rockN, detailN, n, 0.6), rockOrm.rgb)

        let mossC = mlTriplanar(mossAlbedo, geo.worldPos, n, scale * 2.0, 4.0)
        let moss = withNormal(pbr(mossC.rgb, 0.9, 0.0), mlTriplanarNormal(mossNormal, geo.worldPos, n, scale * 2.0, 4.0, 0.7))
        let mossWeight = mlSlopeMask(n, vec3f(0.0, 1.0, 0.0), 0.55, 0.85) * mossCover
        let mossy = mlLayer(rock, moss, rockOrm.a, mossC.a, mossWeight, 0.08)

        let sand = pbr(mlTriplanar(sandAlbedo, geo.worldPos, n, scale * 3.0, 2.0).rgb, 0.95, 0.0)
        let sandy = mixSurface(mossy, sand, 1.0 - mlHeightMask(geo.worldPos.y, sandLine - 0.3, sandLine))

        let wet = 1.0 - mlHeightMask(geo.worldPos.y, waterLine, waterLine + 0.25)
        return withRoughness(withBaseColor(sandy, sandy.baseColor * (1.0 - 0.45 * wet)), mix(sandy.roughness, 0.15, wet))
    }
}
```

`rockORM` packs occlusion (r), roughness (g), metallic (b) and height (a);
`mossAlbedo` carries the moss height in alpha. In Go:

```go
srgb := func(url string) scene.SelenaTexture {
	return scene.SelenaTexture{URL: url, ColorSpace: scene.TextureColorSpaceSRGB}
}
rock, _, err := scene.MaterialFromSelenaArtifact(file, scene.SelenaMaterialOptions{
	Uniforms: map[string]any{
		"rockAlbedo": srgb("/textures/rock_albedo.png"),
		"rockNormal": "/textures/rock_normal.png",
		"rockORM":    "/textures/rock_orm.png",
		"mossAlbedo": srgb("/textures/moss_albedo.png"),
		"mossNormal": "/textures/moss_normal.png",
		"sandAlbedo": srgb("/textures/sand_albedo.png"),
		"waterLine":  0.1,
	},
})
```

### Standard lighting energy

The standard lighting that both StandardMaterial and surface materials use
conserves energy across roughness:

- Multiple scattering for the GGX lobe (Fdez-Agüera 2019). Image light adds
  the energy single-scattering microfacets lose, and direct lights scale the
  lobe by `1 + F0 (1/Ess - 1)`. A white, fully rough, fully metallic sphere
  under uniform white image light now reflects all of it (the white-furnace
  test below). Single scattering alone returns 1 − ln 2 = 0.31 of the light
  at roughness 1 facing the camera, so rough metals look up to about three
  times brighter than before this change; smooth materials barely change.
- Clear coat is a layer: its own GGX lobe with F0 0.04, over a base attenuated
  by the coat's Fresnel, for direct and image light. It replaces the earlier
  additive highlight, so clear-coated materials look different. A
  StandardMaterial's coat roughness is 0.04 (glTF has no coat-roughness field
  in GoSX yet); a surface material sets it with `withClearcoat`.

### Tests

`e2e/selena_surface_e2e_test.go` needs a browser with real WebGPU:

```sh
env GOSX_SELENA_SURFACE_WEBGPU=1 go test -tags e2e -timeout 25m -run 'TestSelenaSurface|TestStandardLightingWhiteFurnace' ./e2e/
```

`TestSelenaSurfaceMatchesStandardMaterial` renders one scene (sky image
light, a shadowing directional light, a point and a spot light, fog, a texture
and a clear coat) with a StandardMaterial and with its surface twin, and
compares the pixels. `TestStandardLightingWhiteFurnace` is the furnace check
above, for both material kinds.

## Scene lights, shadows and fog

A full Selena mesh material reads the renderer's lighting by declaring engine
inputs in its `context` block. Both renderers fill them every frame:

| Input | What the renderer writes |
|---|---|
| `cameraPos`, `cameraForward` | Camera position and view direction (world). |
| `sunDir`, `sunColor` | Toward the first directional light; its color times intensity. |
| `ambient` | Environment ambient color times intensity. |
| `fog` | Fog color in xyz, density in w (0 is off). The renderers' fog is `exp(-(density * distance)^2)`. |
| `lightCount`, `lights` | Up to 8 lights, 4 vec4 each: ambient, directional, point, spot and hemisphere. Rect-area lights are not packed; light probes pack as ambient. |
| `shadow0`, `shadow1` | Per shadow slot: cascade count, bias, filter radius in shadow-map uv (`(1 + 8 * shadowSoftness) / mapSize`), and the casting light's index in `lights`. |
| `shadowSplits0/1`, `shadowMatrices0/1` | Cascade far splits and world-to-shadow-map matrices. |
| `shadowMap0`, `shadowMap1` | The shadow depth maps, one layer per cascade. |

The Selena [lighting module](https://github.com/M31-Labs/selena/blob/main/docs/material-library/lighting.md)
does the per-light math; link it with `"modules": ["lighting"]`. Selena's
`docs/engine-inputs.md#scene-lighting` documents the exact packing. A minimal
lit material:

```selena
material Rock {
    context {
        cameraPos       : vec3
        cameraForward   : vec3
        ambient         : vec3
        fog             : vec4
        lightCount      : float
        lights          : array<vec4, 32>
        shadow0         : vec4
        shadow1         : vec4
        shadowSplits0   : vec4
        shadowSplits1   : vec4
        shadowMatrices0 : array<vec4, 16>
        shadowMatrices1 : array<vec4, 16>
        shadowMap0      : textureDepth2dArray
        shadowMap1      : textureDepth2dArray
    }
    param albedo : color = rgb(0.5, 0.45, 0.4)

    surface(geo) -> color {
        let n = normalize(geo.worldNormal)
        let s0 = mlShadow0(geo.worldPos)
        let s1 = mlShadow1(geo.worldPos)
        var lit = ambient * albedo
        for (var i = 0i; i < 8i; i = i + 1i) {
            lit = lit + albedo * mlLightDiffuse(i, n, geo.worldPos) * mlLightShadow(i, s0, s1)
        }
        return mlFog(lit, geo.worldPos)
    }
}
```

What each renderer provides today:

| | WebGPU | WebGL2 |
|---|---|---|
| Lights, fog, camera, key light | yes | yes |
| Shadow slots | 2 | 2 |
| Cascades per slot | 1 (each slot binds its map as a one-layer array) | up to 4 |
| Shadow casters | directional and spot | directional and spot |

The cascade count is data, not part of the compiled shader, so the same
artifact uses more WebGPU cascades when the renderer provides them. Only
declared names cost anything: a material that declares no lighting inputs
binds nothing extra.

Pages download the lighting code only when they use it. GoSX advertises a
small on-demand chunk, `bootstrap-feature-scene3d-selena-lighting.js` (about
1.7 KB brotli), only on pages whose Selena materials declare `lights`,
`lightCount`, a shadow input, `fog` or `cameraForward`. The renderer loads it on
its first frame and draws without those inputs until it arrives, usually one
or two frames. Without the chunk, WebGL still supplies `cameraPos`, `sunDir`,
`sunColor` and `ambient` as before, and WebGPU supplies none of them.

## Data textures

A Selena `texture2d` param can hold numbers instead of an image: a spectrum row
per audio frame, a scope trace, a lookup table. The shader reads exact texels
with `load(tex, x, y)`; see the Data Textures section of the Selena language
guide. GoSX lets a Go/WASM engine own the texels and update them while the
scene runs.

```selena
material SpectrogramBand {
    param spectrum : texture2d format r16float
    surface(geo) -> color {
        let sz = size(spectrum)
        let mag = load(spectrum, int(geo.uv.x * sz.x), int(geo.uv.y * sz.y)).r
        return rgb(mag, mag * 0.6, 1.0 - mag)
    }
}
```

**Bind the texture by key.** Set the texture param's uniform to
`scene.DataTextureRef(key)`, which is the string `gosx:data:<key>`:

```go
material, _, err := scene.CompileSelenaMaterial(source, scene.SelenaMaterialOptions{
	Uniforms: map[string]any{"spectrum": scene.DataTextureRef("spectrum")},
})
```

Material creation fails if the param is not a 2D texture or the key is empty,
too long or contains whitespace. Until the engine writes the key, the shader
reads a 1x1 placeholder.

**Write texels from the engine.** `scene.TextureWriter` (js/wasm) sends binary
frames to the Scene3D mount with the given element id:

```go
tw := scene.NewTextureWriter("studio-scene")
if !tw.Prepare() { return } // loads the chunk; call each frame until true

tw.Create("spectrum", 128, 16, scene.TextureR16Float) // 128 wide, 16 tall, zeroed
row := scene.AppendFloat16(nil, magnitudes)           // 128 half floats
applied, err := tw.WriteTexture("spectrum", 128, 1, scene.TextureR16Float, row, 0, 3)
```

- `Create(key, width, height, format)` declares the texture. Creating a key
  again clears it, and replaces it if the size or format changed.
- `WriteTexture(key, width, height, format, bytes, originX, originY)` copies a
  `width` x `height` rectangle whose top-left texel lands at
  `(originX, originY)`. `format` must match the texture. `bytes` holds
  `width*height` texels, top row first, little-endian. Texel `(0,0)` is the one
  `load(tex, 0, 0)` reads.
- `Delete(key)` releases the texture.
- `Prepare` returns false until the renderer can take writes. `Err` says why the
  chunk failed to load, for example because no material on the page names a data
  texture.
- A write returns `(false, nil)` while the renderer is not ready, and an error
  for bad arguments (size, format, byte length, rectangle outside the texture)
  or a frame the renderer rejects.

| Format | Bytes per texel | Pack from `[]float32` |
|---|---|---|
| `TextureRGBA8Unorm` | 4 | write the bytes directly |
| `TextureRGBA16Float` | 8 | `scene.AppendFloat16` |
| `TextureRGBA32Float` | 16 | `scene.AppendFloat32` |
| `TextureR16Float` | 2 | `scene.AppendFloat16` |
| `TextureR32Float` | 4 | `scene.AppendFloat32` |

A texture is at most 8192 x 8192 texels and 256 MiB. Keys are page-wide: two
Scene3D mounts that write the same key share one texture, so give each mount its
own prefix. The material's declared `format` must equal the texture's format
(a param with no `format` means `rgba8unorm`); on a mismatch the renderer logs
the error, fires `gosx:scene3d:data-texture-error` and binds the placeholder.

Call `Prepare` and the writes from the frame callback that also writes poses
(see [engine frame loop](engine-frame-loop.md)): a write applies synchronously
and the renderer draws it in that frame.

**How texels reach the GPU.** Every call becomes one binary `GSXT` frame (not
JSON), copied once into a reused JavaScript buffer and applied synchronously, the
same path `StreamWriter` uses for instance transforms. In an engine worker the
frame is transferred to the page. The renderer keeps one CPU copy per key, then
uploads only the changed rectangle:

| | WebGPU | WebGL2 |
|---|---|---|
| Create | `createTexture` in the matching format | `texImage2D` with `RGBA8`, `RGBA16F`, `RGBA32F`, `R16F` or `R32F` |
| Update | `queue.writeTexture` | `texSubImage2D` with `UNPACK_ROW_LENGTH` |
| Filter | nearest sampler for `sampleMode: "load"` and for 32-bit formats | `NEAREST`, `CLAMP_TO_EDGE` |
| Extensions | none | none (WebGL2 core) |

For a 32-bit float texture the WebGPU bind-group entry is `unfilterable-float`
with a `non-filtering` sampler, as the Selena descriptor requires. A WebGL
context that lacks WebGL2 formats fails visibly instead of drawing wrong
values. `requires.glTexSizeUniforms` (GLSL ES 1.00) is honored when a program
declares the `_texSize_<name>` uniform; the WebGL2 renderer uses the GLES 3.00
target, which reads the size from the texture. Custom Selena post passes bind their declared `shaderLayout.textures`
(`gosx:data:<key>`, `gosx:elio:<id>:<export>` and 2D textures) on both
WebGPU and WebGL2. Pure-Go procedural GSXT texture generators include
`scene.BuildColorRampDataTexture`, `scene.BuildColorLUTStripDataTexture`,
`scene.GenerateNoiseFieldFloats`, `scene.BuildNoiseFieldDataTexture` and
`scene.BuildNormalMapFromHeight`. `scene.GenerateSDFShapeFloats` and
`scene.BuildSDFShapeDataTexture` build signed-distance shape fields as
sampled float data, and `scene.BuildBlueNoiseDataTexture` builds a
blue-noise data texture for dithering and fine detail breakup.

Pages download the upload code only when they use it. GoSX advertises the
on-demand chunk `bootstrap-feature-scene3d-data-texture.js` (about 2.7 KB
brotli) only on pages with a Selena material that has `sampleMode` `load` or
`both`, an explicit float `format`, or a `gosx:data:` uniform.

## Compile shaders before the first frame

A browser compiles a shader program the first time something draws with it.
Both renderers compile in the background (WebGL2 with
`KHR_parallel_shader_compile`, WebGPU with `createRenderPipelineAsync`), but a
frame still waits until every program it needs is ready. So an object that
appears mid-game with a material no earlier frame used stops the scene from
drawing while its program links. A lit Selena material held the scene for
100 to 273 ms that way on an RTX 5070 Ti and on an Apple M4 Pro, in both
backends.

`Props.ShaderWarmup` moves that work to boot. List the materials and draw
variants the scene uses after its first frame; they compile at boot, and later
first uses find their programs ready. On WebGL2 the first frame waits until all
of them are compiled. WebGPU draws while they compile, so keep a loading screen
up until the progress reports `ready` if nothing may stall:

```go
props := scene.Props{
    Graph: scene.NewGraph(ground, player),
    ShaderWarmup: &scene.ShaderWarmup{Materials: []scene.WarmupMaterial{
        {Material: lava, CastShadow: true},                 // spawns later
        {Material: hologram},                               // material swap
        {Material: skin, Skinned: true, DoubleSided: true}, // rigged enemies
        {Material: grass, Instances: 4096},                 // instanced scatter
    }},
}
```

Each entry is one material in one variant; a material drawn both static and
skinned needs two entries. An entry compiles the colour program, the extra
program its `Detail` or lobe maps need, and, with `CastShadow` in a scene with
a shadow-casting light, its depth programs. Materials already on visible objects compile for
the first frame anyway, so list what is not on screen at boot: spawned and
hidden objects, material swaps, and the skinned, double-sided, shadow-casting
or instanced copies of a material that already shows.

`PostEffects` and `PostEffectVariants` compile the passes of effects the chain
gets later. A scene without effects then also compiles its own draws for the
effects' render target. `Particles` compiles the point and compute-particle
programs.

The warm-up code ships in its own small script, which a page fetches only when
a scene sets `ShaderWarmup` or `PipelineWarmup`. The mount loads it before the first frame, so
pages without a warm-up download nothing extra.

The mount reports progress while it compiles, for a loading screen:

| Attribute or event | Value |
|---|---|
| `data-gosx-scene3d-shaders` | `compiling`, then `ready` |
| `data-gosx-scene3d-shaders-done` | programs compiled so far |
| `data-gosx-scene3d-shaders-total` | programs requested so far |
| `gosx:scene3d:shader-progress` | bubbling event, detail `{done, total, failed, ready, backend}` |

`total` grows while the first frame discovers programs, so show the phase
("preparing shaders") with the ratio as a hint. In a Go game, add the
warm-up to the boot gate; the task finishes when a frame has drawn with every
listed variant:

```go
surface := scene.NewSurface("arena")
gate.Add(boot.CountTask("shaders", 1, surface.ShaderWarmupProgress))
```

With the four lit materials and two standard ones of
`e2e/shader_warmup_hitch_e2e_test.go` listed, each lit material's first use
drew within 18 to 32 ms (one or two frames) on both GPUs and both backends,
down from 100 to 273 ms. The first frame came up to about 220 ms later than
without the warm-up, because the compiling moved into boot.

The first transmission material is a special case: it adds a screen-space
pass and switches the renderer to an HDR target, and on WebGPU every pipeline
then compiles again for that format. With the warm-up alone it still took
about 100 ms on WebGPU and 110 to 120 ms on WebGL on the Apple M4 Pro (20 to
31 ms on the RTX 5070 Ti). Give the scene a post effect from the start, such as tone
mapping, so the post chain and target format exist before the first
transmission object appears; with that, it drew within 21 to 33 ms on both GPUs:

```go
props.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1}}}
```

A scene without `ShaderWarmup` pays one property read per frame and publishes
nothing. If the renderer is replaced (a WebGPU device loss, or a fallback to
WebGL2), the warm-up runs again on the new renderer.

### Your own pipelines: `PipelineWarmup`

`Props.PipelineWarmup` compiles shaders the scene itself does not name, such
as those of your own pass. Each backend takes the entries in its language:

```go
props.PipelineWarmup = []scene.PipelineWarmupDescriptor{
    {"label": "trail", "vertexGLSL": trailVertex, "fragmentGLSL": trailFragment}, // WebGL2
    {"label": "trail", "wgsl": trailWGSL, "descriptor": map[string]any{ // WebGPU
        "vertex":   map[string]any{"entryPoint": "vs"},
        "fragment": map[string]any{"entryPoint": "fs", "targets": []any{map[string]any{"format": "rgba16float"}}},
    }},
}
```

A WebGPU entry may instead be a `"compute-pipeline"` or `"shader-module"`
(`"kind"`), with one source per stage in `"wgslSources"`. An entry that does
not compile is reported in the browser console with its label; the scene draws
on.

### Remember what a page compiled

```go
props.Environment.PipelineIDBCache = &scene.PipelineIDBCacheConfig{Enabled: true}
```

The browser then stores in IndexedDB what the renderer compiled for the page,
including what appeared long after the first frame, and compiles it in the
background on the next visit. WebGPU stores pipelines and shares each with the
renderer. WebGL2 stores program sources; the renderer still links its own
program, which the browser finds in its shader cache. It needs no list, but it
helps only from the second visit on.

## Hot reload in gosx dev

`gosx dev` watches `.sel` sources. When you save one, it rebuilds the
artifacts with the `build.selena` options from `gosx.config.json` and swaps
the new shaders into the open page: every Scene3D object whose Selena
material has the rebuilt name gets the new program, and keeps its uniform
values, camera and game state. Nothing reloads and the app does not restart.

- A compile error prints in the terminal and in the browser console, for
  example `[gosx dev] build failed: selena materials/lava.sel: SEL2001 at
  3:16: unknown name "missing"`. The page keeps drawing the last good
  shaders.
- The running app still embeds the artifacts it started with. The next full
  page load through the dev proxy rebuilds and restarts it first, so a
  refresh never shows old shaders.
- A save that changes `.sel` files together with Go or `.gsx` files takes the
  usual path: rebuild, restart and reload.
- `gosx dev` also runs the Selena build step when it starts, like `gosx
  build`. `build.selena.disabled` turns both off, and `.sel` saves then
  reload the page.

Materials match by name (`material Lava` in the source and
`shaderLayout.material` in the scene), so keep material names unique across
the project's `.sel` files. Mesh objects are patched in place; a Selena post
effect or points material has no in-place patch, so editing one reloads the
page.

## Editor support

`gosx lsp` serves `.sel` files with the Selena language server, and `selena
lsp` runs it on its own for editors outside a GoSX project. It provides:

- diagnostics from the Selena compiler as you type, with codes such as
  `SEL2001` and the compiler's hint;
- hover with the type of params, context fields, locals and `geo` fields,
  the registry entry of engine inputs such as `sunDir` or `shadowMap0`, and
  the signature and documentation of builtins and material library helpers;
- completion of builtins, material library helpers, the file's own
  functions, params and locals, `geo.` fields for the material kind, engine
  inputs inside a `context` block, and type names after `:`;
- go-to-definition for locals, params, functions, materials, and material
  library helpers, whose sources it writes to the user cache directory.

A file that calls a material library helper links that helper's module
automatically, so `mlFog` resolves without configuration.

To use it, register the `.sel` extension with your editor's LSP client and
point it at `gosx lsp` (or `selena lsp`). For example, in Neovim:

```lua
vim.filetype.add({ extension = { sel = "selena" } })
vim.lsp.config("selena", { cmd = { "gosx", "lsp" }, filetypes = { "selena" } })
vim.lsp.enable("selena")
```

## Game materials

Selena's material library has a `game` module with helpers and example
materials for common game looks: foliage that sways in the wind, toon shading
with outlines, dissolve, hologram, force field, ice, a water surface and
subsurface skin. Link it with the lighting module:

```json
{ "build": { "selena": { "modules": ["game", "lighting"] } } }
```

The examples live in Selena's `examples/material-library` and the helpers are
listed in Selena's `docs/material-library/game.md`. Some need a draw setting on
the GoSX side:

| Example | Set on the material or mesh |
|---|---|
| `foliage.sel` | draw both faces: export the leaves from Blender with Backface Culling off (glTF `doubleSided`); for a `scene.Mesh` built in Go, set `DoubleSided: scene.Bool(true)` on `scene.StandardMaterial` (or `CustomMaterial`), which renders both faces on `scene.Mesh`, `scene.InstancedMesh` and `scene.CustomMaterial` |
| `hologram.sel`, `force-field.sel` | `Standard: scene.StandardMaterial{BlendMode: scene.BlendAdditive}` in `SelenaMaterialOptions`; for the force field also `DepthWrite: scene.Bool(false)` on the mesh |
| `dissolve.sel` | animate the `progress` uniform from Go |

Foliage reads the scene wind through the `wind` and `windGust` engine inputs,
in the encoding of `scene.Wind`. Both renderers populate `wind` and
`windGust` automatically for Selena materials from the scene wind, so the
shaders see them without any per-material wiring. Add every game material
that appears after the
first frame to `ShaderWarmup`.

## Jersey numbers and nameplates from one texture

A `scene.TextAtlas` is one texture that holds many short labels, such as
jersey numbers, player names or unit tags. The browser draws it with the canvas
2D API when the scene mounts, so a team of 44 players needs one texture and one
material, not 44 textures. Each label gets one cell of a grid; a material picks
its player's cell by UV region.

```go
numbers := scene.TextAtlas{ID: "numbers", CellWidth: 128, CellHeight: 96}
plates := scene.TextAtlas{ID: "plates", CellWidth: 192, CellHeight: 48,
    Background: "#f2d14b", Color: "#111111"}
for _, p := range roster {
    numbers.Labels = append(numbers.Labels, strconv.Itoa(p.Number))
    plates.Labels = append(plates.Labels, p.Name) // "" leaves the plate blank
}
props.TextAtlases = []scene.TextAtlas{numbers, plates}
```

Use `Texture()` as the texture URL and choose the cell per player:

- **Selena materials.** Pass `Texture()` as the `texture2d` param and
  `RegionUniform(i)` as a `vec4` param. The `game` module's `mlAtlasUV`,
  `mlRectLocal` and `mlRectMask` map a part of the mesh's UVs onto the cell;
  Selena's `examples/material-library/jersey.sel` puts a number on a shirt
  this way:

  ```go
  shirt := jersey // one compiled Jersey material
  shirt.Uniforms = maps.Clone(jersey.Uniforms)
  shirt.Uniforms["labels"] = numbers.Texture()
  shirt.Uniforms["labelRect"] = numbers.RegionUniform(i)
  ```

- **Standard materials.** Set `Texture: plates.Texture()` and draw the label on
  `plates.Quad(i, width, height)`, a rectangle whose UVs cover cell `i`. Use
  `BlendMode: scene.BlendAlpha` so a blank cell stays see-through.

Regions use the image convention: (0, 0) is the texture's top-left corner and
v grows downward. glTF models follow it, so `numberRect` in `jersey.sel` is in
the same UV space a Blender export writes. A mesh you build in Go needs UVs in
that convention too.

Things to know:

- Each label shrinks to fit its cell inside `Padding`. An empty label leaves
  its cell transparent. Give the cells the aspect ratio of the area that
  shows them, or the label is stretched and loses detail.
- An atlas may be at most 4096 pixels on a side; `Validate` reports a larger
  one, and `Props` drops it. Use smaller cells or a second atlas.
- The texture URL carries a hash of the labels and style, so changing a label
  makes a new texture, which the renderer loads like a new image.
- The browser draws with the fonts it has when the scene mounts. Load a web
  font before mounting, or the labels use the fallback font.
- `InstancedMesh` has no per-instance UV region, so instanced copies cannot
  pick different cells. Use one `Mesh` per character; the meshes still share
  one shader and one texture.
- The drawing code ships in its own small script, which a page fetches only
  when a scene declares `TextAtlases`; the mount loads it before the first
  frame. Atlases added by a later update load it then and appear a moment
  later.

`TestTextAtlasDrawsDistinctNumbersOnCharacters` in `e2e/` draws 44 characters
this way and checks that every jersey shows a different number.

## Live visual manipulation and look presets

Patch uniforms in place, without rebuilding the scene, across all 8 scene
targets with `scene.PatchUniformsCommand`,
`scene.PatchObjectUniformsCommand`, `scene.PatchMaterialUniformsCommand` and
`Surface.PatchUniforms`. Wire command `19` targets `object`, `material` and
`model` + `attachment`, plus `instancedMesh`, `instancedGLB`, `points`,
`computeParticles` and `post`.

Compose reusable looks with `scene.VisualLook` and `ApplyToProps`. Blend or
animate between looks with `InterpolateVisualLook`, and emit the in-between
states with `TransitionCommands`.

## Custom post, flow fields, transitions and uniforms

Recent additions for custom looks and richer materials:

- **Hex color uniforms.** A `vec3`/`vec4` uniform — scalar or array — may be
  given as a hex color string: `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`.
  Both renderers decode it, expanding short digits and padding a missing
  alpha to fully opaque (`vec4`) or dropping it (`vec3`).
- **Integer and vector uniforms.** `int`, `uint` and `bool` uniforms are
  supported as scalars and arrays, as are `Vector3` and `Euler` values where
  a `vec3` is expected.
- **Custom post from Selena.** `CustomPostFromSelenaMaterial` and
  `CustomPostFromSelenaArtifact` build a custom post pass from a compiled
  Selena material or artifact; `CompileSelenaCustomPost` compiles the
  material side.
- **Flow fields.** `BuildORMDataTexture` packs roughness/metalness data into
  a data texture. `GenerateCurlFlowFloats` computes curl-noise flow values
  and `BuildCurlFlowDataTexture` uploads them as a float data texture for
  shaders that advect or scatter along the flow.
- **Look transitions from commands.** `VisualLook.CommandTransition` emits
  the transition between two looks as ordinary scene commands.
- **Multi-target material animation.** `MaterialAnims` targets resolve by
  prefix: `post:<name>`, `instanced:<id>`, `points:<id>`, `particles:<id>`,
  `model:<id>` and `material:<name>`; a plain mesh ID resolves the mesh
  itself. Animation through any of these targets edits that target's live
  uniforms; on a built-in material it sets `color`, `emissive`, `roughness`,
  `metalness` or `opacity`.
- **Scene transition commands.** `CommandTransition` accepts command kinds
  `0`–`19`, interpolating numeric values and `#rrggbb` hex colors on any
  non-discrete key (for example `groundColor` or `emissiveColor`); identity
  keys such as `target`, `attachment` and `shape` switch only at the end.
- **Material library.** The Selena material library gained further helpers
  in its linked modules for common shading setups; see Selena's
  material-library documentation for the current list.
