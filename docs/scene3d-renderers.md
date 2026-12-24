# Scene3D renderer reference

Choose a browser renderer by the features your scene uses. The [v1 support contract](scene3d-v1-support.md) explains which combinations have hardware evidence.

<!-- Generated from scene/capability with go generate ./scene/capability. -->

## Backend capability, fallback and hardware evidence

WebGPU is the preferred browser backend when available; the renderer can fall back to WebGL2. Metal is not a browser-selectable backend: a browser may use Metal underneath WebGPU, but that does not establish a separate Metal renderer or parity. “Not claimed” means this reference has no capability or parity assertion, not that a feature is impossible. Hardware evidence means validated devices and configurations, not API support alone; see the [v1 support contract](scene3d-v1-support.md).

| Capability / feature | WebGPU | WebGL2 | Metal |
| --- | --- | --- | --- |
| Backend role | Preferred browser backend | Browser fallback | Not directly selectable in browser; may underlie WebGPU |
| HDR / EDR | Output-path and display dependent; no general hardware claim here | Output-path and display dependent; no general hardware claim here | Not a separately certified browser backend here |
| DAG | No parity claim in this reference | No parity claim in this reference | No separate renderer parity claim |
| DDGI | See `global-illumination` in the feature matrix below | See `global-illumination` in the feature matrix below | No separate renderer parity claim |
| VSM | See `virtual-shadow-maps` in the feature matrix below | See `virtual-shadow-maps` in the feature matrix below | No separate renderer parity claim |
| Splats | See [Gaussian splats](scene3d-splats.md); no backend parity claim here | See [Gaussian splats](scene3d-splats.md); no backend parity claim here | No separate renderer parity claim |
| Water wakes | Spectral ocean and water-system pools; see [water wakes](scene3d-water-wakes.md) | Not supported: the simulation is a WebGPU compute pass | No parity claim |
| Lit2D | Separate 2D renderer; see [Lit 2D reference](lit2d-oracle.md) | Separate 2D renderer; see [Lit 2D reference](lit2d-oracle.md) | No Scene3D parity claim |
| Hardware evidence | Consult the v1 support contract; no blanket certification implied | Consult the v1 support contract; no blanket certification implied | No standalone browser hardware certification implied |

## Renderer features

The table shows whether each renderer draws a feature. A supported feature can use an approximation. See the material table for shading details. Hardware certification is separate.

Native is the Go renderer in `render/bundle`, which draws `scene/preview` images. Its column is tested on the CPU device. No GPU result is claimed.

| Feature | WebGPU | WebGL2 | Canvas 2D | Native |
| --- | --- | --- | --- | --- |
| clustered-lighting | supported | unsupported | unsupported | unsupported |
| compute-particles | supported | unsupported | unsupported | partial |
| elio-vfx | supported | unsupported | unsupported | unsupported |
| environment-map | supported | supported | unsupported | partial |
| environment-probes | supported | unsupported | unsupported | unsupported |
| global-illumination | supported | unsupported | unsupported | unsupported |
| gpu-bvh | supported | unsupported | unsupported | unsupported |
| gpu-cull | supported | unsupported | unsupported | partial |
| gpu-picking | supported | supported | unsupported | supported |
| ibl | supported | supported | unsupported | unsupported |
| light-probe-sh | supported | supported | unsupported | unsupported |
| line-dashed | unsupported | unsupported | supported | unsupported |
| many-lights | supported | unsupported | unsupported | supported |
| mip-streaming | supported | unsupported | unsupported | unsupported |
| ocean | supported | supported | unsupported | unsupported |
| path-tracing | supported | unsupported | unsupported | unsupported |
| rect-area-light | supported | supported | unsupported | unsupported |
| rect-area-specular | supported | supported | unsupported | unsupported |
| skinning | supported | supported | unsupported | partial |
| sky-environment | supported | supported | unsupported | unsupported |
| sky-gradient | supported | supported | unsupported | unsupported |
| sky-physical | supported | supported | unsupported | unsupported |
| temporal-upscale | supported | unsupported | unsupported | unsupported |
| transmission | supported | supported | unsupported | partial |
| virtual-shadow-maps | supported | unsupported | unsupported | unsupported |
| water-object-mesh-shadow-pass | supported | unsupported | unsupported | unsupported |
| water-object-texture-pass | supported | supported | unsupported | unsupported |
| water-simulation | supported | supported | unsupported | partial |

## Native renderer gaps

The native renderer reports each gap that a scene meets. Read `Result.Bundle.Diagnostics` from `scene/preview`, or `FrameStats` from `render/bundle`.

| Feature | Native | What happens |
| --- | --- | --- |
| clustered-lighting | unsupported | every light is shaded for every pixel, without light clusters |
| compute-particles | partial | a program that renders many frames sees particles; a one-frame preview does not. Authored kernels, emitter shapes and alpha blending are ignored |
| elio-vfx | unsupported | the particle fountain is not simulated or drawn |
| environment-map | partial | the program must register a KTX2 cube; other sources are replaced by colors made from the file name |
| environment-probes | unsupported | no probe data is loaded or blended |
| global-illumination | unsupported | surfaces get no light from other surfaces |
| gpu-bvh | unsupported | no triangle tree is built, because nothing traces rays |
| gpu-cull | partial | a built-in kernel culls instances; an authored kernel is ignored |
| ibl | unsupported | the prefiltered radiance, irradiance and BRDF images are not loaded |
| light-probe-sh | unsupported | a light probe is shaded as flat ambient light without its coefficients |
| line-dashed | unsupported | line objects draw nothing |
| mip-streaming | unsupported | surface textures of custom materials are not loaded |
| ocean | unsupported | no ocean surface is drawn |
| path-tracing | unsupported | the scene is always rasterized |
| rect-area-light | unsupported | the light adds nothing, because its width and height do not reach the renderer |
| rect-area-specular | unsupported | the light adds nothing, because its width and height do not reach the renderer |
| skinning | partial | a program can supply a skinned mesh and its bones; scenes cannot, because glTF models are not loaded |
| sky-environment | unsupported | the background is one color |
| sky-gradient | unsupported | the background is one color |
| sky-physical | unsupported | the background is one color |
| temporal-upscale | unsupported | there is no temporal pass |
| transmission | partial | the surface shading changes, but the scene behind is not refracted and transmissionMap is ignored |
| virtual-shadow-maps | unsupported | one ordinary shadow map is drawn instead |
| water-object-mesh-shadow-pass | unsupported | objects cast no shadow into the water |
| water-object-texture-pass | unsupported | objects are not refracted or reflected by the water |
| water-simulation | partial | a fixed wave formula replaces the simulation, so drops and objects do not move the water |
| custom materials and shaders | unsupported | standard shading replaces the authored shader |
| decals | unsupported | there is no decal pass |
| deformable bodies | unsupported | there is no deformable solver |
| fog | unsupported | the material shader has no fog term |
| glTF models | unsupported | model files are not loaded |
| inline and generated mesh geometry | unsupported | only the built-in shapes are drawn |
| orthographic camera in scene props | unsupported | previews always use the perspective camera |
| per-instance colors and attributes | unsupported | every instance has the same color |
| point clouds | unsupported | there is no point pipeline |
| ribbons | unsupported | there is no ribbon pipeline |
| screen-space reflections | unsupported | there is no SSR pass |
| splats | unsupported | there is no Gaussian splat pipeline |
| sprites, labels and HTML surfaces | unsupported | the renderer draws no images or text over the scene |
| temporal anti-aliasing | unsupported | FXAA always runs instead |
| terrain | unsupported | no terrain mesh is built |
| wireframe, unlit and additive looks | unsupported | materials are filled, lit and alpha blended |

## Material fidelity

Exact means the shader evaluates the published model for the listed inputs. Approximate means it substitutes a simpler calculation or omits an input. Canvas 2D draws no shaded materials.

| Material feature | Renderer | Fidelity | What to expect |
| --- | --- | --- | --- |
| anisotropy | webgpu | exact | tangent-frame anisotropic GGX and correlated Smith visibility (gosxAnisotropicGGX) stretch highlights along anisotropyRotation and anisotropyMap |
| anisotropy | webgl | exact | tangent-frame anisotropic GGX and correlated Smith visibility (gosxAnisotropicGGX) stretch highlights along anisotropyRotation and anisotropyMap |
| clearcoat | webgpu | exact | GGX clearcoat lobe evaluates clearcoatRoughness, clearcoatRoughnessMap, clearcoatNormalMap perturbation and clearcoatNormalScale with energy conservation |
| clearcoat | webgl | exact | GGX clearcoat lobe evaluates clearcoatRoughness, clearcoatRoughnessMap, clearcoatNormalMap perturbation and clearcoatNormalScale with energy conservation |
| diffuse-transmission | webgpu | approximate | thin surfaces transmit diffuse backlighting with a linear alpha mask and sRGB tint. Indirect light from probes uses the front hemisphere |
| diffuse-transmission | webgl | approximate | thin surfaces transmit diffuse backlighting with a linear alpha mask and sRGB tint. Indirect light from probes uses the front hemisphere |
| dispersion | webgpu | exact | chromatic RGB refraction split in volumeTransmission shifts R/G/B IOR around material.dispersion |
| dispersion | webgl | exact | chromatic RGB refraction split in volumeTransmission shifts R/G/B IOR around u_dispersion |
| iridescence | webgpu | exact | Belcour-Barla thin-film interference (gosxThinFilm) evaluates iridescenceIOR, thickness bounds and iridescenceThicknessMap |
| iridescence | webgl | exact | Belcour-Barla thin-film interference (gosxThinFilm) evaluates iridescenceIOR, thickness bounds and iridescenceThicknessMap |
| object-motion-blur | webgpu | approximate | Retained and skinned meshes supply velocities. TAA.TrackInstances also tracks moving opaque instances with stable IDs. Blended instances mark reactive pixels. Untracked instances use camera motion. |
| object-motion-blur | webgl | approximate | retained and skinned meshes supply velocities on float targets. Tracked opaque instances can share the TAA velocity pass. Other geometry uses camera motion |
| sheen | webgpu | exact | Charlie sheen lobe (gosxSheenLobe) and directional albedo conservation (gosxSheenAlbedo) take sheenColor, sheenRoughness and both maps |
| sheen | webgl | exact | Charlie sheen lobe (gosxSheenLobe) and directional albedo conservation (gosxSheenAlbedo) take sheenColor, sheenRoughness and both maps |
| specular | webgpu | exact | KHR specular factor, colour and both textures set the dielectric F0 and F90 that direct and image light share |
| specular | webgl | exact | KHR specular factor, colour and both textures set the dielectric F0 and F90 that direct and image light share |
| subsurface | webgpu | approximate | material subsurface mask drives opt-in screen-space separable SSS diffusion via the hair-sss post pass; direct lighting shades as opaque without hairSSS enabled |
| subsurface | webgl | unsupported | no scene input and no shader path: skin and wax shade as opaque surfaces |
| transmission | webgpu | approximate | refracts a screen-space copy of the opaque scene with object-scaled path length (volumeThicknessScale); glass does not refract other glass |
| transmission | webgl | approximate | refracts a screen-space copy of the opaque scene with object-scaled path length (volumeThicknessScale) and transmissionMap; glass does not refract other glass |

## Draw in a web worker

Set `Props.OffscreenWorker` to run the renderer in a worker on a transferred
canvas. The page keeps the scene, controls, picking and DOM layers, and sends
the worker what changed in each frame.

```go
yes := true
props := scene.Props{OffscreenWorker: &yes}
```

The mount sets `data-gosx-scene3d-offscreen="worker"` when the worker draws.
Otherwise the page draws as usual and
`data-gosx-scene3d-offscreen-fallback` says why: the browser has no
OffscreenCanvas, the scene's renderer needs the page (splats, text atlases,
water, deformables, HTML textures, DOM region effects), or the worker failed.
A worker scene cannot use `setFrameDriver`.
