# Scene3D renderer reference

Choose a browser renderer by the features your scene uses. The [v1 support contract](scene3d-v1-support.md) explains which combinations have hardware evidence.

<!-- Generated from scene/capability with go generate ./scene/capability. -->

## Renderer features

The table shows whether each renderer draws a feature. A supported feature can use an approximation. See the material table for shading details. Hardware certification is separate.

| Feature | WebGPU | WebGL2 | Canvas 2D |
| --- | --- | --- | --- |
| clustered-lighting | supported | unsupported | unsupported |
| compute-particles | supported | unsupported | unsupported |
| environment-map | supported | supported | unsupported |
| environment-probes | supported | unsupported | unsupported |
| gpu-cull | supported | unsupported | unsupported |
| gpu-picking | supported | supported | unsupported |
| ibl | supported | supported | unsupported |
| light-probe-sh | supported | supported | unsupported |
| line-dashed | unsupported | unsupported | supported |
| many-lights | supported | unsupported | unsupported |
| mip-streaming | supported | unsupported | unsupported |
| ocean | supported | supported | unsupported |
| rect-area-light | supported | supported | unsupported |
| rect-area-specular | supported | supported | unsupported |
| skinning | supported | supported | unsupported |
| sky-environment | supported | supported | unsupported |
| sky-gradient | supported | supported | unsupported |
| sky-physical | supported | supported | unsupported |
| temporal-upscale | supported | unsupported | unsupported |
| transmission | supported | supported | unsupported |
| water-object-mesh-shadow-pass | supported | unsupported | unsupported |
| water-object-texture-pass | supported | supported | unsupported |
| water-simulation | supported | supported | unsupported |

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
