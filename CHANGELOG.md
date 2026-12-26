# Changelog

## v0.71.0

### Breaking

- **Building engine surfaces is its own package (`engine/surface/surfacebuild`):**
  - `Discover`, `LowerToBytecode` and `OnBuildEvent` moved there from `engine/surface`, with their types `LoweringResult`, `BuildEvent` and `BuildEventHook` and the constants `BuildSuccess` and `BuildFailure`. Import `m31labs.dev/gosx/engine/surface/surfacebuild` and write `surfacebuild.Discover(root)` instead of `surface.Discover(root)`. Behavior and the files in `.gosx/cache/surfaces` stay the same.
  - `surface.Handler`, `surface.NewRenderer` and everything else in `engine/surface` keep their import path. A program that only draws surfaces no longer links the `.gsx` compiler.
- **Telemetry operations (`telemetry`):**
  - `(*Telemetry).ObserveOperation` takes a `telemetry.OperationEvent` instead of a `server.OperationEvent`. `telemetry.Enable` attaches it to the app, so most programs never call it. If yours does, pass `telemetry.OperationEvent(event)`.

### Added

- **More of a scene in the native renderer (`render/bundle`, `scene/preview`):**
  - `scene/preview` and `gosx scene` draw `Props.OrthographicCamera`, from typed props and from JSON, with the same edges and zoom as the browser. Shadow cascades fit its box. `preview.Options.OrthographicCamera` sets one directly.
  - Fog (`fogColor`, `fogDensity`) fades meshes as in the browser. Particles stay clear of it, and `scene.native.unsupported_particle-fog` says so.
  - `InstancedMesh.Colors` tints each instance. Alpha fades an instance of a blended material and counts toward `AlphaCutoff`.
  - Unlit materials and the `flat`, `ghost`, `glass`, `glow` and `matte` kinds draw as in the browser, and an unlit color comes out as authored. See-through materials blend after the opaque ones, the farthest mesh first and by ID at the same depth, and hide their back faces unless `DoubleSided` is set. Additive ones add light.
  - `Wireframe: true` draws the outline of a mesh with the same lines and line colors as the browser. An `InstancedMesh` stays filled, also as in the browser. The renderer now applies the opacity, blend mode and kind of a material to the world lines of an object, and the CPU device draws those lines.
  - Meshes with inline vertices draw: `BufferGeometry` and every generator built on it, such as `ExtrudeGeometry`, `RingGeometry` and `IcosahedronGeometry`, for a `Mesh` and an `InstancedMesh`. They cast shadows and take clicks. `engine.RenderInstancedMesh.Vertices` carries the triangles. Vertices behind a URL of `GeometryAssets` are still reported and not drawn.
  - `DoubleSided`, `EmissiveColor` and `NormalScale` work. A double-sided material shows its back faces and casts shadows from them.
  - `engine.RenderWorld` holds the parts of a frame that most scenes leave out: sky, ocean, terrain, wind, baked light, probes, subsurface settings and clustered lighting. Programs that build their own frames set it as `RenderEnvironment.World`.
  - `Environment.ClusteredLighting` works: a pixel shades only the lights that reach its part of the view. Scenes with 16 to 256 lights that have a `Range` draw faster on the GPU, with the same picture. Programs that build their own frames set `engine.RenderWorld.ClusteredLighting`.
  - `Environment.Ocean` draws the sea with the waves, light, foam and sky reflection of the browser, at the heights of `OceanQuery`. With `Bathymetry`, or with `Shoreline` and a terrain, the water gets shallow and clear, and breaks and foams at the shore. A `Spectrum` draws the wind sea of browser WebGPU, with its foam, `Presentation` and slow changes from one sea state to another. `Reflections` show the scene in the water: `ssr` what the picture shows, `planar` also the hidden sides of meshes and models, except those with `PlanarReflection` false. `Masks` and `Wake` are not drawn yet, and a warning names each one that a scene sets. Programs that build their own frames set `engine.RenderWorld.Ocean`. **This changes how existing native scenes look**, if they have an ocean: it was missing before.
  - `Environment.Terrain` draws the ground of the browser: the same patches, layers with their textures, splat map and slopes, and shadows on it and from it. A preview reads the heights of a `Src` from a local file or data URL. A terrain with `Tiles` is not drawn yet, and a warning says so. Programs that build their own frames set `engine.RenderWorld.Terrain`. **This changes how existing native scenes look**, if they have a terrain: it was missing before.
  - See-through copies of an `InstancedGLBMesh` are drawn from the farthest to the nearest, as in the browser. Before, they kept the order of `Instances`, so a far copy could cover a near one.
  - `Environment.Wind` sways the plants of a `Scatter` as in the browser, with the same gusts at the same time. Programs that build their own frames set `engine.RenderWorld.Wind` and `engine.RenderInstancedMesh.Wind`. Scenes with both look different in native windows, previews and posters than before.
  - `Environment.Probes` light the surfaces inside their boxes, as in browser WebGPU, with blending, overlap, intensity and reflections that follow the walls of `Projection`. Programs that build their own frames set `engine.RenderWorld.Probes`. Scenes with probes look different in previews and posters than before. A probe that cannot be used is reported, and so are probes beside a cube environment map.
  - `Subsurface` spreads the light under skin and wax in scenes with `Environment.HairSSS`, as in browser WebGPU, with its `ScatterRadius` and `SampleCount`. Programs that build their own frames set `engine.RenderWorld.Subsurface` and `engine.RenderMaterial.Subsurface`. Hair strands are still not drawn, and a preview now says so. Scenes that don't enable `HairSSS` look the same.
  - `DiffuseTransmission`, `DiffuseTransmissionColor` and their maps let light from behind shine through thin surfaces such as leaves, paper and lampshades, as in the browser, for every kind of light and for environment images. A material without `DiffuseTransmission` looks as before. **This changes how existing native scenes look** if they set it, because native windows, previews and posters ignored it. The note `scene.native.unsupported_diffuse-transmission` is gone.
  - The vertex colors of a model (`COLOR_0`) multiply the color and the opacity of its material. `engine.RenderMeshVertices.Colors` holds them for programs that build their own frames. **This changes how existing native scenes look**, if they show a model whose file has vertex colors.
  - glTF and GLB models draw, for `Model` and `InstancedGLBMesh`: the node tree, materials with embedded or separate PNG and JPEG textures, lights, `Fit` and `FitAlign`, `MorphWeights`, instancing, quantized and meshopt-compressed vertices. Name the folder of the files in `preview.Options.AssetRoots`. Points, lines, vertex colors, Draco and KTX2 are reported and not drawn.
  - Models play the clip that `Animation` names, at `preview.Options.Time`, with their `AnimationSpeed` and `Loop`. Clips move nodes, skins and morph weights, and an instance of an `InstancedGLBMesh` stands at its own `AnimationTime`. A clip that the file does not hold gives `scene.preview.model_clip_missing`.
- **Reading compressed GLB files in Go (`assetpipe/gltfedit`):**
  - `Document.DecodeCompressedViews` decompresses `EXT_meshopt_compression`, and `Document.BufferViewBytes` returns embedded images. `Parse` accepts a GLB without a binary chunk when its buffer is empty.
- **Meshes with millions of triangles (`assetpipe/meshlet`, `scene`, `client/runtime/scene3d`):**
  - `meshlet.WriteHierarchy` writes a mesh at every level of detail with a tree over its pieces. With `VisBuffer` on WebGPU, the GPU picks the detail for each part of the mesh, skips what is off screen or hidden, and draws no more triangles than the picture needs. The mesh appears coarse and sharpens while the file loads. See `docs/scene3d-streaming.md`.
  - Of a big file, the browser loads only the parts that the picture needs, with HTTP range requests. `VisBufferConfig.CacheBytes` limits the graphics memory for them, 256 MB by default.
  - The mesh shows the color, normal, roughness, metalness, occlusion and glow maps of its material. They stay in place as the detail changes.
  - A mesh can have several materials. `meshlet.Mesh.Materials` gives each triangle its own, and `meshlet.Join` makes one mesh of parts that have one each. The borders between them stay closed and in place at every level of detail.
  - `VisBufferConfig.Materials` names the materials of the mesh. Each shows its own maps, and a change shows at once in a scene that is open.
  - Zeros for `meshlet.Mesh.Normals` light each triangle by the way it faces. A mesh of thousands of separate pieces works too: its coarsest version takes several pages. A page doesn't draw a file that needs a newer GoSX than it has, and the browser's console says so.
  - `VisBufferConfig.Placements` draws thousands of copies of the mesh with two draw calls. A picture that needs more pieces than the GPU's lists hold gets coarser until they fit.
  - `VisBufferConfig.CastShadow` and `ReceiveShadow` give the mesh and its copies shadows. The GPU picks their detail for each shadow map as well, half as fine as in the picture. `Environment.VSM` holds them too.
  - `BuildDAG` measures how far each coarser level is from the mesh in shape, texture and light, instead of adding up estimates. A picture of 10,000 copies of a mesh with 1.2 million triangles needs 1.3 instead of 3.4 million triangles, and highlights on shiny copies are closer to the mesh. Holes and loose parts, such as leaves, count with their real size, and signs, posters and windows that have their own piece of the texture keep their outline. A single mesh seen from near keeps more triangles than before, 51,000 instead of 36,000 in our test rock at one pixel, and loads about half as many pages again. With a small `CacheBytes` it can look coarser; a higher `LODErrorPixels` or more memory brings the old cost back. A build takes about twice as long. Build assets for `WriteDAG` and `WriteHierarchy` again to get this.
- **Preset materials that draw both sides (`scene`):**
  - `scene.MaterialStyle` has `DoubleSided`. Glass, ghost, glow, flat and matte meshes draw the front only, and `DoubleSided: scene.Bool(true)` brings the far side back.
- **Experimental SIMD matrix math in the native renderer (`render/bundle`, `render/bundle/anim`):**
  - Build with Go 1.28 and `-tags gosx_simd` to multiply animated instances and bone palettes with the processor's vector instructions, on amd64, arm64 and WebAssembly. The results are the same to the last bit as in the default build, which still uses plain Go. Older Go versions ignore the tag. A WebAssembly build with the tag loads only where the runtime supports SIMD.
  - The default build got faster too. With 10,000 animated instances, the renderer's processor time per frame fell from 1.9 to 1.3 ms on a 2.1 GHz Xeon, and to 0.9 ms with the tag.
  - On arm64, the matrix products of bone palettes no longer use fused multiply-adds, so the last bits of a palette can change.
- **Previews and posters on all processors (`render/gpu/headless`, `scene/preview`):**
  - The CPU renderer draws the rows of a picture on every processor that `GOMAXPROCS` allows. Each pixel is the same as before. On 4 cores, a 640 by 360 preview with four materials and shadows takes 127 instead of 212 ms, and 288 instead of 805 ms with `SSAO`.
  - A post effect registered with `RegisterPostExecutor` still runs on one goroutine.
- **Contact shadows in the native renderer (`render/bundle`):**
  - `scene.ContactShadows` runs in native scenes, previews and posters, with every setting of the browser. Before, native scenes reported the effect and left it out. `engine.RenderPostEffect` has the new field `Direction`.
  - The last row of a floor in front of a wall no longer stays light under `ContactShadows`, as in the browser.
- **SMAA in the native renderer (`render/bundle`):**
  - `scene.SMAA` runs in native scenes, previews and posters, with every setting of the browser, in place of the closing FXAA. Before, native scenes reported the effect and ran FXAA.
- **God rays in the native renderer (`render/bundle`):**
  - `scene.GodRays` runs in native scenes, previews and posters, with every setting of the browser, from the sun of a physical sky or the first directional light. Before, native scenes reported the effect and left it out.
- **See-through surfaces without sorting in the native renderer (`render/bundle`):**
  - `scene.WBOIT` runs in native scenes, previews and posters, with every setting of the browser. See-through meshes that cross each other then blend. Picking still finds the nearest one. Before, native scenes reported the effect and left it out.
- **Motion blur in the native renderer (`render/bundle`):**
  - `scene.MotionBlur` runs in native scenes, with every setting of the browser. It blurs along the way of the camera and of each mesh that moved or changed its pose. Groups of instances follow the camera, unless `TAA.TrackInstances` is set. A single picture, such as a preview or a poster, shows no motion and stays sharp. Before, native scenes reported the effect and left it out.
- **Joint scales and gear on native models (`scene/preview`):**
  - Native previews and posters draw `Model.JointScales` and `Model.Attachments`, in the pose of the animation clip, with the material and shadow rules of the browser. Before, they reported both as ignored.
  - An attachment on a joint that no skin of the model has gives the warning `scene.preview.model_joint_missing`.
- **Points and lines of native models (`scene/preview`):**
  - Native previews and posters draw the points, lines, line loops and line strips of a glTF file, for `Model` and `InstancedGLBMesh`, with the colors and sizes per point and the settings in the `extras` of the file. `Fit` measures them too. Before, they left them out and said so in `scene.preview.model_partial`.
- **Selected meshes in native previews (`scene/preview`):**
  - A mesh with `Selected` glows a little, and with `OutlineColor` or `OutlineWidth` it gets lines on its edges, as in the browser. Before, native previews and posters left both out and reported it.
- **Overlay meshes in the native renderer (`render/bundle`, `scene/preview`):**
  - `Overlay` and `OverlayOrder` of a `Mesh` or an `InstancedMesh` work in native scenes, previews and posters as in the browser: `always` shows through everything, and `bias` through a surface just in front. Before, such a mesh stayed hidden, and previews reported it. `engine.RenderInstancedMesh` has both fields, and `gpu.DepthStencilState` has `DepthBias` and `DepthBiasSlopeScale`.
- **`DepthWrite` of meshes in the native renderer (`render/bundle`, `scene/preview`):**
  - An opaque mesh with `DepthWrite` off no longer hides what draws after it, and a see-through mesh with `DepthWrite` on hides what lies behind it, as in the browser. Before, native scenes reported the field and left it out. `engine.RenderInstancedMesh` has the new field `DepthWrite`, and native scenes now follow the one of `engine.RenderObject`.
- **Rim light of materials in the native renderer (`render/bundle`, `scene/preview`):**
  - `RimStrength`, `RimColor` and `RimPower` of a `StandardMaterial` add light at the silhouette of a mesh. Before, native scenes reported the fields and left them out. `engine.RenderMaterial` has the same three fields.
- **`SpecularAA` in the native renderer (`render/bundle`, `scene/preview`):**
  - A material with `SpecularAA` gets rougher where its normal turns fast, so highlights on small and curved parts don't flicker, as in the browser. Before, native scenes reported the field and left it out. The presets that set it look a little softer: `AnodizedMetalMaterial`, `CarPaintMaterial`, `CarbonFiberMaterial`, `CopperMaterial`, `GoldMaterial`, `JadeMaterial`, `MarbleMaterial`, `MatteClayMaterial`, `ObsidianMaterial` and `TitaniumMaterial`. `engine.RenderMaterial` has `SpecularAAVariance` and `SpecularAAThreshold`.
- **Spinning and floating meshes in native previews (`scene/preview`):**
  - `Spin`, `Drift`, `DriftSpeed` and `DriftPhase` of a `Mesh` work in native previews and posters, at `preview.Options.Time`, with the formulas of the browser. Its children and the instances with it as `ParentNode` move along. Before, native previews reported the fields and drew the mesh where it was authored.
- **Clear coat in the native renderer as in the browser (`render/bundle`, `scene/preview`):**
  - **This changes how existing native scenes look.** `Clearcoat` is a reflecting layer with its own `ClearcoatRoughness` now. Its highlight follows the light and it mirrors the surroundings. Before, a white spot faced the camera wherever the light was, and native scenes reported `ClearcoatRoughness` and left it out. `engine.RenderMaterial` has `ClearcoatRoughness`; zero is a polished coat.
- **Sheen in the native renderer as in the browser (`render/bundle`, `scene/preview`):**
  - **This changes how existing native scenes look.** `Sheen` is a layer of fibers with its own `SheenColor` and `SheenRoughness` now. It takes its light from the lights and the surroundings and dims what lies below. Before, the edge glowed in the base color even in the dark, and native scenes reported the two fields and left them out. `engine.RenderMaterial` has both fields.
- **Anisotropy in the native renderer as in the browser (`render/bundle`, `scene/preview`):**
  - **This changes how existing native scenes look.** `Anisotropy` stretches the highlight and smears the mirrored surroundings along the texture, turned by `AnisotropyRotation`. Before, it only made the highlight smaller, and native scenes reported the rotation and left it out. It is strongest in the presets `BrushedMetalMaterial` (0.72), `CarbonFiberMaterial` (0.64), `TitaniumMaterial` (0.34), `CopperMaterial` (0.28), `AnodizedMetalMaterial` (0.2) and `IridescentMaterial` (0.18). `ChromeMaterial` and `GoldMaterial` set 0.08. `engine.RenderMaterial` has `AnisotropyRotation`.
- **Iridescence in the native renderer as in the browser (`render/bundle`, `scene/preview`):**
  - **This changes how existing native scenes look.** `Iridescence` lays a thin film over the surface, whose colors come from its thickness (`IridescenceThicknessMax`, 400 nm by default) and refractive index (`IridescenceIOR`, 1.3 by default). Before, it only tinted the edge of an object, and native scenes reported the two fields and left them out. The presets `HologramMaterial`, `IridescentMaterial`, `CrystalMaterial`, `AnodizedMetalMaterial`, `TitaniumMaterial` and `CarPaintMaterial` set it. `engine.RenderMaterial` has the two fields too.
- **Glass in the native renderer as in the browser (`render/bundle`, `scene/preview`):**
  - **This changes how existing native scenes look.** A material with `Transmission` shows the scene behind it, bent by `IOR` and `Thickness`, blurred by its roughness, and colored by `AttenuationColor` and `AttenuationDistance`. `Dispersion` splits the colors. Before, it only got a paler color, and native scenes reported the last four fields and left them out. The presets `PBRGlassMaterial`, `CrystalMaterial`, `FrostedAcrylicMaterial`, `HologramMaterial` and `JadeMaterial` set it. `engine.RenderMaterial` has the four fields too.
  - Glass shows the solid meshes behind it, but no other glass, as in the browser.
- **Vertex colors of glTF models (`client/runtime/scene3d`):** meshes of a model draw their vertex colors (`COLOR_0`), multiplied with the base color, on WebGL2 and WebGPU. **A model that carries them looks different.**
- **Colors of model instances (`client/runtime/scene3d`, `scene`):** `MeshInstance.Color` colors every instance of a model in the browser, not only animated opaque crowds.
- **Camera-following foliage window across floating-origin shifts (`scene`, `client/runtime/scene3d`, #1204):** opt-in `FollowCamera` mode anchors grass blades to world cells without reallocation, offsets wind phase and shifts trample stamps and footprints across floating-origin rebases, centers culling on the camera when enabled, and reuses the terrain storage buffer when heights and grid dimensions match (per-frame uniforms grow from 240 to 272 bytes).
- **Spectral ocean query parity and live vessel ocean sync (`client/runtime/scene3d`, #1205):** browser `ocean-query.ts` matches Go's spectral `SwellWaves` evaluation (float64 time, clamped `choppiness`/`surf`, shoaling, tangents, velocity, and safe non-function `floor` handling) while keeping fallback `probe()` calls on Gerstner waves; mounted vessels rebuild queries and reload bathymetry charts when `environment.ocean` updates (including mapping changes with the same `src`, `reset()` before `advance()`, and generation-guarded in-flight loads).
- **Multi-tile streamed terrain (`scene`, `scene/schema`, `client/runtime/scene3d`, #1206):** `Terrain.Tiles`, `TileLoadRadius`, and `TileUnloadRadius` stream terrain tiles with radius hysteresis eviction, symmetric X/Z seam normal blending, `WeakSet` seam-peer tracking, schema validation (`levels >= 1`, duplicate defaulted IDs, and rejecting `Environment.Foliage` combined with tiled terrain), and a dedicated lazy `bootstrap-feature-scene3d-terrain-tiles.js` chunk gated on non-empty `Terrain.Tiles`.
- **Custom overlay depth bias and LOD hysteresis (`scene`, `scene/schema`, `client/runtime/scene3d`, #1208):** `OverlayBias` (`*OverlayDepthBias`) overrides depth bias on `OverlayBias` meshes, instanced meshes, and ribbons across WebGPU and WebGL2 (preserving distinct Selena pipelines and value-based retained mesh digest comparison); opt-in `LODHysteresis` prevents boundary flicker across LOD groups with independent per-kind state, array/object `lodCenter` support, and preservation through GLB batching and hydration.

### Fixed

- **Canvas boards and engines start once (`client/js`):** boards and engine surfaces no longer start a second time when a deferred part of the page brings another board, island or engine. A page that was left no longer starts its engines on the next one.

- **The waves of an `Ocean` with a `Spectrum` are drawn where `scene.OceanQuery` has them.** They were drawn up to 12.5 m off along x and z, half a texel of each wave texture, on WebGL2 and WebGPU. The heights that `SetProbe` returns and the water under a boat on WebGPU move with them. The sea has the same waves, in slightly different places.
- **3-axis floating-origin environment and LOD center rebasing (`client/runtime/scene3d`, #1207):** `world-host.ts` rebases `lodCenter` arrays and objects without mutating caller records, shifts `terrain` (without double-shifting `layers` via `heightOffset`), `ocean` (linear bounds and `signed-sqrt` `heightOffset`), `volumetricFog`/`volumetrics` (`baseHeight` up to ±1e6 m and light arrays), and authored `waterWakes` emitters on all 3 axes; `terrain.ts` keeps `nodeMin`/`nodeMax` relative to `baseY` and invalidates `shadowID` via `sceneTerrainPlace` when moved; `foliage-wgpu.mts` refreshes terrain uniforms in place without reallocating `terrainBuffer`; `water-wakes-bridge.ts` aligns wake origins even while paused (`delta === 0`).

- **Meshes that spin or float (`scene`, `client/vm`):**
  - A mesh turned by more than 90 degrees around Y spins the way that `Spin` says, not backwards. A mesh that spins or floats inside a turned `Group` does so along the axes of that group, as it already did in a scaled or spinning group.
  - Go raycasts find these meshes where the browser draws them at `scene.AtTime`. That holds for `Raycast`, `SceneAccelerator`, `PackGraph`, HTML surfaces that spin, and copies that hang on a moving mesh. Without a time they use time 0, where a floating mesh can already be away from its `Position`.
  - In the render bundles that Go builds in `client/vm`, a light or a sprite that is a child of a spinning mesh stands where it was authored. The position of the mesh was added twice.
  - In the same bundles, the children of a mesh with `Drift` float with it. They stayed where they were authored while the mesh moved away.
- **Traces of the scene harness (`scene/harness`):**
  - `Session.Trace` and `TracePointer` meet the scene as the last `Render` call showed it, or as at `Options.Time` before the first one. They always used time 0.
- **Opacity and see-through materials of glTF models in the native renderer (`scene/preview`):**
  - A `Model`, `InstancedGLBMesh` or attachment with an `Opacity` below 1, a `BlendMode`, or `GlassMaterial`, `GhostMaterial` or `GlowMaterial` draws like a mesh with that material. Before, a file whose own material is opaque stayed solid. **This changes how existing native scenes look** where a model sets one of these.
  - A cut-out file keeps its cutoff under an `Opacity`, and loses it under the three see-through materials.
  - A mesh with `Opacity: scene.Float(0)` is invisible in previews and posters, as in the browser. Before, it was solid.
- **Unsaved edits in the motion inspector (`gosx dev`):**
  - The motion inspector keeps unsaved edits when a save or the editor moves their program to another line, and lists edits whose program is gone.
- **Very bright light in the native renderer (`render/bundle`):**
  - Light of about 100,000 or more no longer turns surfaces, glowing decals, the sky or god rays black under post effects. Colors stop at 65,000, just below the end of the half floats that a scene is drawn into. Pictures below that stay the same.
  - See-through meshes under `WBOIT` keep their colors in bright light. Before, they went wrong from a light of about 300 on.
- **Texture maps of clear coat, sheen, iridescence, anisotropy and glass in the native renderer (`render/bundle`, `scene/preview`):**
  - `ClearcoatRoughnessMap`, `ClearcoatNormalMap` with `ClearcoatNormalScale`, `SheenColorMap`, `SheenRoughnessMap`, `IridescenceThicknessMap` with `IridescenceThicknessMin`, `AnisotropyMap`, `TransmissionMap` and `ThicknessMap` work in native windows, previews and posters, also in glTF files, with the channels of the browser. Before, native scenes reported them and left them out. `engine.RenderMaterial` has the same fields.
  - A material with several of these maps draws each at 512 by 512 pixels, as in the browser. A material with one map keeps its size.
  - Registering new pixels for an occlusion, height or specular map no longer leaves its materials with the old, destroyed texture.
- **Rim light of materials (`client/js/bootstrap-src`):**
  - `RimStrength`, `RimColor` and `RimPower` of a mesh now draw in the browser on WebGL2 and WebGPU. The fields reached the page but got lost before the shaders, so only models with a material override showed a rim. A scene that sets `RimStrength` looks different.
- **First color of a `CanvasBoard` (`client/js`):**
  - Rectangles in the first color that a board uses were painted grey (`#888888`) by the default 2D painter. They have their own color now.
- **Black meshes in large pictures with `VisBufferConfig.TileClassify` (`client/runtime/scene3d`):**
  - In a picture of more than 65,535 tiles of 8 by 8 pixels, about 2720 by 1540, a material that covered most of it was not drawn, because WebGPU allows no more workgroups in a row. That takes a raised `Props.MaxPixels` and a raised `PostFX.MaxPixels`.
- **Packed maps in KTX2 files (`island`):**
  - The page asks for the KTX2 reader at once if the `ORMMap` of a material needs it, as it does for the other maps. Before, the browser found out later.
- **Virtual shadow maps that follow the camera (`client/runtime/scene3d`):**
  - With `VSMConfig.ClipmapLevels`, the finest shadows are around the camera. Before, they were always around the middle of the world, so shadows elsewhere stayed coarse.
  - With `StaticPageCache`, a caster that moves draws only the pages under its old and its new place again. Before, every page was drawn again, and in every frame if one animated body was in the scene. A page now draws only the casters that reach into it. The copies of a meshlet asset count one by one too.
  - With `StaticPageCache`, a shadow changes with its caster: when the texture, the UVs or the `AlphaCutoff` of a cut-out change, or its texture arrives late, when an instanced mesh gets another shape, and when cloth or procedural geometry moves.
  - With `StaticPageCache`, a moving camera draws only the pages that come into view. Before, a pool with too few pages drew some of them again in every frame, even for a still camera.
  - A light that is turned off and on again no longer brings back pages from before a caster moved.
  - With `StaticPageCache`, a sun that turns slowly over a wide scene no longer leaves old shadows behind. They could be hundreds of texels off.
  - The maps reach as far as procedural geometry casts shadows, not only as far as the meshes do.
  - With `StaticPageCache`, a mesh that is hidden takes its shadow with it. In scenes that a Go island plans, a mesh that comes back into sight brings its shadow again.
  - What is out of the camera's sight casts its whole shadow into view. Before, the upper part of a tall object could be missing from it.
- **Shadows of instanced meshes (`client/runtime/scene3d`):**
  - Shadow maps fit instanced meshes. In a scene without ordinary meshes in view, a group far from the origin had no shadows on WebGL2 and coarse ones on WebGPU.
  - On WebGPU, an `InstanceStreamQuantizedTRS` batch whose instances are all at one height no longer stretches the shadow maps to 65,535 units, which made their shadows far too coarse. An empty one no longer stretches them to the middle of the world. With `Environment.FloatingOrigin`, its shadows and its GPU-driven instances are where the batch is.
  - Shadow maps hold the top and the bottom of instanced torus knots.
- **Colors of native scenes without post effects (`render/bundle`, `scene/preview`):**
  - The native renderer tone mapped the background, so `#202830` came out as a light gray-blue. The background now shows as authored, and see-through and additive materials mix with the colors on screen, as in the browser. See-through surfaces look weaker for it: unlit white with `Opacity: 0.5` over black is 128 of 255, where v0.70.0 showed 157. A scene with a post effect, `Environment.ToneMapping` included, keeps its look.
  - Native previews (`gosx scene`, `scene/preview`, the CPU device in `render/gpu/headless`) drew color textures too bright, because they read the sRGB texels as linear light. A real GPU was right already.
- **CSS colors in the native renderer (`render/bundle`, `scene/preview`, `render/gpu/scenehost`):**
  - Native scenes, previews and posters read every color form that the browser renderers read: names such as `tomato`, `rgb()`, `hsl()`, `hwb()`, and hex colors with 3, 4, 6 or 8 digits. Before, most fields read only `#rrggbb`. A material with any other form was light gray and a background dark gray. Scenes that use such colors look different now.
- **Hidden objects and levels of detail in native previews (`scene/preview`):**
  - `scene/preview`, `gosx scene` and posters leave out meshes and models with `Visible: false`. Before, they drew them.
  - Of a `LODGroup` they draw the level for the distance to the camera, as in the browser. Before, they drew all levels on top of each other.
- **Seams in CPU-rendered see-through surfaces (`render/gpu/headless`):**
  - Two triangles that share an edge both drew the pixels on it, so a see-through face showed its diagonal. The CPU device now follows the top-left rule of a GPU.
- **Rough metals in the native renderer (`render/bundle`, `render/gpu/headless`):**
  - Direct light on rough surfaces, rough metals most, came out darker than in the browser. Native now returns the light that bounces between the facets of a rough surface, with the browser's formula. Most other surfaces change by one or two of 255 steps.
- **Environment images in the native renderer (`render/bundle`, `scene/preview`):**
  - `Environment.EnvironmentMap` now lights native scenes and previews with a PNG, JPEG, Radiance HDR or KTX2 image, with the formula of the browser renderers. Before, native lit the scene with colors made from the file name. `EnvRotation` also turns a registered cube in the same direction as the browser now.
  - `Environment.IBL` lights native scenes too: the radiance and irradiance cubes and the BRDF table, as `assetpipe/ibl` bakes them. `engine.RenderWorld.IBL` names them in a frame.
- **Light probes in the native renderer (`render/bundle`, `scene/preview`):**
  - `LightProbe.Coefficients` and `Environment.IBL.SphericalHarmonics` light native scenes from the direction they describe, with the formula of the browser renderers. Before, a probe gave flat light and the harmonics of an environment did nothing. `engine.RenderLight.Coefficients` and `engine.RenderIBL.SphericalHarmonics` carry them in a frame.
- **Shadows of every light in the native renderer (`render/bundle`, `scene/preview`):**
  - Spot lights, point lights and further directional lights with `CastShadow` cast shadows in native scenes, with their `ShadowBias`, `ShadowSize` and `ShadowSoftness`. Before, only the first directional light did. The lights share up to 64 shadow maps, and a point light takes six. A light past that limit is reported. `engine.RenderLight` gains `ShadowSoftness`.
- **Lights without `CastShadow` in the native renderer (`render/bundle`):**
  - The first directional light cast a shadow in native scenes even without `CastShadow`. It now casts none, as in the browser. If a later directional light has `CastShadow`, that light takes the shadow cascades. A program that fills `engine.RenderBundle` itself and wants the shadow must set `CastShadow` on the light. A bundle without lights keeps the shadow of its built-in light. Scenes of shared engine programs (`client/vm`) now pass `castShadow` of their lights on.
- **Rectangular lights in the native renderer (`render/bundle`, `scene/preview`):**
  - `RectAreaLight` lights native scenes from its shape, with highlights, `Range` and `Decay`, by the formula of the browser. Before, it added no light. `engine.RenderLight` gains `Width` and `Height`.
- **Area lights of the environment in the native renderer (`render/bundle`, `scene/preview`):**
  - `Environment.AreaLights` lights native scenes with rect, disk and tube lights, with `Tangent`, `TwoSided` and `CastShadow`, by the formula of the browser. Before, they added no light. Native has no limit of 32 lights. `engine.RenderLight` gains `Tangent`, `TwoSided` and the kind "tube-area".
- **Lights with fields left out, in native scenes (`scene/preview`):**
  - Native scenes and previews gave every light without an `Intensity` the strength 1, and a light without a `Color` plain white. They now take the defaults of the browser: 0.28 for an ambient light, 1.1 for a point light, 0.25 for a light probe, and the color `#f3fbff`. A `DirectionalLight` without a `Direction` shines from the side and casts its shadow. Pictures of such scenes change a little.
- **Skies in the native renderer (`render/bundle`, `scene/preview`):**
  - `Environment.Sky` draws behind native scenes in the "gradient" and "environment" modes, with `Blur`, `Intensity` and the colors of the browser. The "physical" mode draws its daylight, sun disk, horizon tint, darkening, `Night` layer and `Clouds` too, but not yet the light of `NeuralIBL`. The clouds drift and dim the stars, and look like those of browser WebGL2. Before, native scenes had a background of one color. `engine.RenderWorld.Sky` carries it in a frame.
- **Point clouds in the native renderer (`render/bundle`, `scene/preview`):**
  - `Points` draws in native scenes, previews and posters: the square, focus and glow styles, sizes in pixels or by distance with `MinPixelSize` and `MaxPixelSize`, colors, blend modes, `DepthWrite`, spin, fog and procedural generators, by the formulas of the browser's WebGPU renderer. Before, a point cloud was only reported. `engine.RenderPoints` gains `Style`, `MinPixelSize` and `MaxPixelSize`. A cloud with an authored shader draws with the built-in look and is reported.
- **Particle colors in the native renderer (`render/bundle`):**
  - With `Config.SRGBColors` and a surface format that encodes sRGB itself, such as `bgra8unorm-srgb`, compute particles came out too bright. They now show their authored colors.
- **Sprites in the native renderer (`render/bundle`, `scene/preview`):**
  - `Sprite` draws in native scenes, previews and posters: PNG, JPEG and GIF images with size, scale, anchor, offset, opacity, priority, drift, `Fit` and `Occlude`, at the place and size of the browser. Before, native scenes left sprites out. An image that cannot be read draws nothing and is reported. The soft shadow that a page draws under a sprite is missing. `bundle.ProjectPoint` returns the pixel where a camera draws a position.
- **Labels in the native renderer (`render/bundle`, `scene/preview`):**
  - `Label` draws in native scenes, previews and posters, with the layout, box, shadow, colors, alignment, priority, `Collision`, `Occlude`, drift and limits on width and lines of the browser. Before, native scenes left labels out. `bundle.Config.Fonts` and `preview.Options.Fonts` take the TrueType fonts that labels name; without one, a label shows in the Go fonts. `ClassName` has no effect, and a see-through label does not blur what lies behind it.
- **Progressive models in live scenes (`client/runtime/scene3d`):**
  - A model with `Progressive` stayed on its preview file if any record in the scene had a transition or an animation, and the page reported `full-preload-failed`. On pages with their own `bootstrap.js` tag this happened in every scene. The model now changes to its full file, also when it arrives by a live command or while another model leaves with an exit transition.
  - It could also stay on the preview in any scene if a live command moved the model while its files were loading. A move by command while the full file took over was lost as well.
  - A model that set its own color, opacity, roughness, metalness, emission or blend mode lost them when the full file took over, and it could no longer be picked. It keeps them now.
  - Models that a live command sets while the full file takes over stay. Before, the old preview came back over them.
  - A model whose exit transition ended while other models were loading came back and stayed. So did one that a live command moved or changed during its exit. Both are gone now.
  - A `SetModels` command no longer starts the download of a full file again if the model still needs it, and it ends the download if no model does.
  - A batch of live commands that fails while it waits for the motion code no longer blocks the batches after it.
- **Animated materials on pages with their own `bootstrap.js` tag (`client/js`):**
  - They stood still if nothing else on the page needed the WASM runtime, because `bootstrap.js` didn't load it for them. It now does, after the page is up, and the materials start to move when it arrives. Such a page without `wasm_exec.js` still shows the scene with still materials, and logs an error. Pages with the scripts of `PageHead()` were right already.
  - They still stand still if the page already runs a smaller runtime, because that one stays: after a soft navigation from a page with islands, or if the scene comes as a streamed part of such a page. With `bootstrap.js` this is also so after a page with hubs.
  - A streamed part that still waits when the reader opens the next page ends with its page. Before, it could start on the next page.
- **Features that `bootstrap.js` can't load (`client/js`):**
  - A page with its own `bootstrap.js` tag logs one error if it asks for a feature that this file doesn't have, such as the workbench, netplay or `gosx.CanvasBoard`. Before, that part of the page just stayed empty. `docs/immutable-asset-caching.md` says what to use instead.
- **Labels that wrapped too early (Scene3D):**
  - The border of a `Label` took two pixels from the width that its text was laid out for, so a label such as "Gate 4" broke onto a second line, also with `MaxLines: 1`. The text now has its full width, and the box is as large as `Collision` takes it to be, two pixels less high than before.
- **Lines in the native renderer (`render/bundle`, `scene/preview`):**
  - `LinesGeometry` and everything made of it, such as `GridHelper` and `BoxHelper`, draws in native scenes, previews and posters, with `Width`, dashes, opacity and the colors of the browser. Before, native scenes left lines out and drew only the outlines of wireframes, one pixel wide. An `InstancedMesh` of lines or with a `Wireframe` draws every instance. A line that starts behind the camera is cut at the near plane. `engine.RenderObject` has the new fields `LineWidth`, `LineDash`, `DashSize` and `GapSize`, in pixels of the frame.
- **Temporal antialiasing in the native renderer (`render/bundle`):**
  - `scene.TAA` runs in native scenes, with `HistoryWeight`, `ClampGamma` and `DepthThreshold` as in the browser. Before, native scenes reported the effect and ran FXAA. The camera may move: the history follows it, and starts again after a cut, a change of size or lens, or where a surface comes into view. `Upscale` is reported as ignored. A preview or poster is one frame without a history, so FXAA smooths it and the preview says so.
  - Meshes that move, change their pose or bend with a skeleton take their history along, so their edges stay smooth. Groups of instances do so with `TrackInstances`, as in the browser. Behind a moving see-through mesh the history counts less.
- **Screen-space reflections in the native renderer (`render/bundle`):**
  - `scene.SSR` runs in native scenes, previews and posters, with every setting of the browser. Before, native scenes reported the effect and left it out. Polished surfaces mirror what the picture shows; normal maps bend the reflection and roughness fades it. Listed before `scene.TAA`, the history smooths its noise. In native scenes, an effect that is listed before `scene.TAA` now runs before it.
- **Projected decals in the native renderer (`render/bundle`):**
  - `scene.Decals` runs in native scenes, previews and posters, with every setting of the browser: atlas cells, lit and multiply materials, normal, roughness and emissive maps, layers and fades. Before, native scenes reported the effect and left it out. A native program adds the records of a `DecalPool` to `RenderPostEffect.Records` itself; a pool that is only named is reported.
  - `gpu.BlendDst` multiplies by the color of the target, on every backend.
- **Sharpening and film grain in the native renderer (`render/bundle`):**
  - `scene.Sharpen` and `scene.Grain` run in native scenes, previews and posters, with every setting of the browser. Before, native scenes reported both and left them out.
  - FXAA then runs in front of them, so it doesn't smooth the grain away. A scene that lists `scene.FXAA` behind them keeps that order.
- **Ambient occlusion with a horizon in the native renderer (`render/bundle`):**
  - `scene.GTAO` runs in native scenes, previews and posters, with every setting of the browser. Before, native scenes reported the effect and left it out. Corners and contacts lose part of their ambient light, direct light stays, and the noise is averaged over the frames. A flat floor seen at a flat angle keeps its light, which it does not in the browser yet.
- **Post effects in the native renderer look as in the browser (`render/bundle`):**
  - The tone curve runs at its place among the effects. Effects behind it, such as `ColorGrade` and `Vignette`, work on the colors of the screen, and effects in front of it on light. Before, native scenes always applied the curve last, so a grade came out with other colors.
  - A `Background` keeps its authored color when an effect runs and the scene sets no tone curve. Before, `Bloom` or `Vignette` made it lighter. A curve from `Environment.ToneMapping`, `Environment.Exposure` or `scene.Tonemap` takes the background along, as in the browser.
  - Native scenes with post effects therefore change their look. Scenes without effects stay as they are. Previews no longer warn about `toneMapping.environment`.
- **Default light of a scene in the native renderer (`scene/preview`):**
  - Native scenes, previews and posters add no light of their own any more, so they are as dark as in the browser. Before, a scene without `SkyIntensity` or `GroundIntensity` got a full sky and ground light on top of its own. Now a scene that has lights, or sets any light in `Environment`, gets exactly that light, and a scene without either gets the soft sky of the browser. To brighten a scene, raise its `AmbientIntensity` or `SkyIntensity`. A program that fills `engine.RenderBundle` itself keeps the old light unless it sets the new `RenderEnvironment.NoDefaultLight`.
- **SSAO in the native renderer (`render/bundle`):**
  - `scene.SSAO` draws in native scenes, previews and posters as in the browser, with the same pass as `scene.GTAO` and all its settings. Before, native scenes ran an older effect that put dark rings around objects in front of a distant background, dimmed direct light and ignored `Slices`, `Steps`, `Falloff`, `BilateralBlur` and `IndirectStrength`. A scene that lists both effects runs the first.
- **Bright colors in CPU-rendered 3D pictures (`render/gpu/headless`):**
  - Posters, `gosx scene` and picture tests cut every color at full brightness before tone mapping, which shifted the hue of bright objects and weakened bloom. Half-float targets now keep the bright values, as a GPU does. GPU rendering is unchanged.
- **Material changes on meshlet assets (`client/runtime/scene3d`):**
  - The mesh of `VisBufferConfig.DAGURL` follows its material when a program changes the color, roughness or another value. Before, it kept the values from when its file was requested.
- **Mirrored animated models (`client/runtime/scene3d`):**
  - A model with a skeleton that a negative scale mirrors now looks like its mirror image. Before, a double-sided one was too dark, because it was lit from behind, and a one-sided one showed its inside. This applied to both renderers, and in WebGL2 also to a crowd under a mirrored group.
- **Moving objects in ray traced scenes (`client/runtime/scene3d`):**
  - Moving one object in a scene with global illumination or path tracing no longer hashes the whole ray tracing tree on the CPU. At 200,000 triangles a move takes 182 ms instead of 1,446 ms, and 2 ms instead of 893 ms with `RefitDynamic`.
- **`det.Log2` is accurate near 1 (`det`):**
  - Just above 1 most digits of its result were wrong, and up to about 1.25 the last ones. Between 0.5 and 2 it now uses the method of Go 1.28's `math.Log2`, within 2 units in the last place.
  - Results in that range change, in the same way on every platform. Regenerate recorded values, such as replays or golden files, that depend on them.
- **Long runs of comments (`gosx`, `highlight`, `format`):**
  - Reading a source file with many comment lines in a row now takes time in step with its length. Highlighting and formatting grew with the square of the length since v0.63.0, and compiling did in older releases too: a `.gsx` file with 16,000 comment lines took 27 seconds to compile and now takes 0.03 seconds. Apps that read source themselves with the parser of GoSX, gotreesitter, had the same delay on every page that did so.
  - The fix is in gotreesitter, so GoSX now uses a newer version of it. `.gsx` files accept more of Go with it: groups on one line such as `const (A = 1; B = 2)`, `if ; ok {}` and `switch ; x {}` with an empty first statement, and methods with type parameters. In a file with a syntax error, some colors and nodes after the error can differ.
  - Run `go mod tidy` after the upgrade. An app that calls gotreesitter itself gets the newer version too. Some functions are gone there: `ExtractImports`, `ExtractCalls` and the rest of the Facts API are now in `m31labs.dev/canopy/pkg/facts`. `QueryCursor.NextCapture` returns captures in the order of the text. The upgrade notes in gotreesitter's changelog list the rest.
- **`gosx perf` sees every lost WebGPU device (`perf`):**
  - A page whose lost device was replaced by another WebGPU renderer counted as undisturbed, so its load time could fail a budget by chance. It is now measured once more, and is inconclusive if it recovers again. The report lists lost devices under `scene.mounts[].deviceLoss`.
- **Page expressions (`route`):**
  - Pages read their expressions from their own table again instead of a shared cache behind a lock. A page with 100 rows takes 25% less time when four processor cores render at once. `gosx dev` frees old versions of a page that uses a Go struct of its folder.
- **Mood choices (`editor`):**
  - `Options.MoodChoices` works again: the mood is a dropdown with a preview of the icon and animation.
- **Full match archive (`netplay`):**
  - `Relay.HistoryError` reports an archive that is full. Before, the relay stopped recording without an error.
- **`wasm_exec.js` (`engine/surface`):**
  - `RuntimeHandler` serves the file from the output of `gosx build`, so it fits the runtime and needs no compiler on the server. A program moved out of that folder asks TinyGo, then Go.
- **Levels of detail (`client/runtime/scene3d`):**
  - Points, particles, lights, labels, sprites and instanced meshes in a `scene.LODGroup` pick their level by the camera's distance to the group. Before, the distance was measured from the origin of the world, so a group elsewhere showed the wrong level or none.
- **Floating origin (`client/runtime/scene3d`):**
  - With `Environment.FloatingOrigin`, terrain, the grass on it, crowds, area lights and reflection probes move with the origin like the rest of the scene. Before, they stayed behind and vanished far from the origin.
- **Volumetric fog (`client/runtime/scene3d`):**
  - WebGPU fog keeps its history when the camera's near and far distances differ from the fog's, so it is smoother.
- **Shared IDs (`scene`):**
  - A scene with two meshes or two groups that share an ID mounts again. Children stand where they were authored, and a log line asks for separate IDs. The browser draws the last mesh of an ID and moves its children with it, unless an earlier mesh with the same ID has children too: then the last mesh's children stay where they are, as the log line says.
- **Static shadows (`client/runtime/scene3d`):**
  - A static shadow follows its object after every move. Some moves between round positions, such as a box 2 units wide from (1, 0, 0) to (-1, 0, 0), left the shadow behind under some lights.
- **Live frame time target (`client/runtime/scene3d`):**
  - `updateSceneProps` with only `adaptiveTargetFrameMS` or `targetFrameMS` now changes the target of a running scene at once. Before, it did nothing.
- **Night light in a day cycle (`client/runtime/scene3d`):**
  - `Environment.EnvIntensity` now scales the light at night as it scales the noon. Before, it had no effect at night, so a scene that sets it looks different there: brighter above 1, darker below.
- **Lit line batches (`client/runtime/scene3d`):**
  - An `InstancedMesh` of `LinesGeometry` is lit by the size of its points, as ordinary lines are. Before, each instance was lit as if it were 1.2 units large, so lit line batches can look different.
- **Global illumination (`client/runtime/scene3d`):**
  - WebGPU global illumination no longer flickers in a still scene when a small bright object lights it. The light settles on its average, so such a scene can look a little brighter or darker than in one of the old flashes. A light that comes on or goes out still shows within a few frames, and a small change of a light takes a few frames longer.
- **Splat posters (`client/runtime/scene3d`):**
  - The poster picture of a splat goes away when the splat is ready, also when its ID holds a quote or a backslash.
- **WebGL2 transparency (`client/runtime/scene3d`):**
  - A resize with `scene.WBOIT` no longer leaves a vertex array object behind.
- **Bloom at its threshold on WebGL2 (`client/runtime/scene3d`):**
  - The default `Bloom` grows from zero at `Threshold` on WebGL2, as on WebGPU and in native scenes. Before, a pixel just above the threshold glowed at full strength at once, and a highlight near the threshold flickered.
  - **This changes how scenes look:** `Bloom` without a `Mode` glows less on WebGL2. A lower `Threshold` or a higher `Strength` brings the old look back. `Mode: "mip"` is unchanged.
- **Selected and mirrored meshes on WebGL2 (`client/runtime/scene3d`):**
  - A selected mesh with an outline and a mirrored mesh keep their faces when another mesh has the same shape. Before, WebGL2 drew those faces at the origin of the scene. v0.70.0 has this fault.
- **Effects with TAA (`client/runtime/scene3d`):**
  - On WebGPU with `scene.TAA` and `MSAASamples: 1`, effects that read depth, such as ambient occlusion, reflections and depth of field, no longer use the last frame's depth on every second frame.
  - On WebGPU, `scene.TAA` now smooths the noise of `SSAO`, `GTAO` and `SSR` when they come before it at the start of the effect list, as on WebGL2. Existing scenes with that order look different: reflections flicker less, and reflections and contact shadows get softer edges. Put `scene.TAA` first to keep the old order.
  - A still scene with TAA is smoothed also when its tab was hidden while it loaded, or when a shader took long to compile. Before, it could stay without anti-aliasing until something moved.
- **Shaders that fail on WebGL2 (`client/runtime/scene3d`):**
  - A detail or layer shader that fails to compile leaves the plain material instead of stopping the frame, also in browsers without `KHR_parallel_shader_compile`, such as Firefox.
- **Go tests notice a new bundler version (`internal/runtimebundle`):**
  - After an update of esbuild or another bundler module in `go.mod`, tests on your machine used the old compiled runtime until a runtime source changed. Now they compile it again.
- **Labels, sprites and HTML hide behind filled meshes (`client/js`, `scene`):**
  - `Occlude` works with filled meshes. Before, only objects drawn as lines hid them. Transparent meshes, characters drawn as a crowd and an `InstancedMesh` hide nothing in the browser.
  - Pages that already set `Occlude` look different: their labels disappear behind filled meshes, as the field says.
- **Motion inspector of `gosx dev` (`dev`):**
  - The motion inspector no longer throws when a picked target leaves the page, and a saved draft that no longer fits its program can be opened and discarded.
  - An edit of a key stays on that key when another draft slot saves a new key or moves one. Before, the edit could be written to the wrong key.
  - The inspector can save to the source again. On the dev server it showed "Could not read motion source."
- **Animated characters under the pointer (`client/runtime/scene3d`):**
  - Hover, click and drag find an animated character where it stands and in its
    current pose. Before, they tested the pose and the place it was modelled in.
  - If a page follows a character with an invisible picking box, the character
    itself can now be the nearer hit; set `pickable: false` on the character to
    keep the box's ID.
- **Shadow cadence on WebGPU (`client/runtime/scene3d`, `scene`):**
  - On WebGPU, `QualityRung.ExpensivePassCadence` now skips shadow maps, as documented. A rung with a cadence of 3 redraws them every third frame. Before, WebGPU redrew them in every frame.
  - Automatic quality uses a cadence of 2 on its `balanced` tier and 3 on `survival`, so a shadow of a moving object can follow one or two frames late when a scene runs slowly. WebGL2 already did this.
- **Optics lens and scroll offset (`client/runtime/scene3d`):**
  - The optics lens magnifies once. In a moving scene the view zoomed in further with every frame and stayed there after the lens was off.
  - `getCamera()` counts `scrollCameraOffset` once.
- **Wide lines (`client/js`):**
  - Wide and dashed lines, and hairlines in the same scene, take the `Opacity` of their material. Before, they always drew at full strength, so pages with a faint, ghost, glass or glow line of this kind now show it fainter.
- **Software GPUs (`client/runtime/scene3d`):**
  - A software GPU gets the constrained quality tier in browsers that report `isFallbackAdapter` on the adapter's info.
- **Post effects of engine programs (`client/vm`):**
  - `SceneAdapter.RenderBundle` now carries every setting of a post effect, and the materials and decals of `scene.Decals`. Before, it kept a dozen settings by name and dropped the rest, for example `Slices` of `GTAO` and `MaxDistance` of `SSR`. The diagnostic `native-postfx-unsupported` no longer names effects that the native renderer runs.
- **Fabric under an environment image in WebGPU (`client/runtime`):** sheen takes the light of the image as it is, as in WebGL2. It was tinted with the color of the surface and left `EnvIntensity` out, so dark fabric stayed dark. **Such fabric looks brighter in WebGPU now.**
- **Turned brushed metal in glTF files (`client/runtime/scene3d`):** `anisotropyRotation` turns the highlight and no longer changes its strength. At 45 degrees the effect was gone, and at 90 degrees it pointed along the wrong axis. **Models with a rotation look different in the browser now.**
- **Turned brushed metal in glTF files, native (`scene/preview`):** the rotation of `KHR_materials_anisotropy` turns the highlight and no longer changes its strength, as in the browser.
- **See-through models (`client/runtime/scene3d`):** `Opacity` and `BlendMode` in the material of a glTF model work when the file's own material is opaque.
- **Glass, ghost and glow on models (`client/runtime/scene3d`):** `GlassMaterial`, `GhostMaterial` and `GlowMaterial` show on glTF models as they do on meshes.
- **Models that fade (`client/runtime/scene3d`):** a glTF model that fades in or out keeps the transparency of its own material and of its file, and a skinned model no longer stays invisible after it has faded in. An animated opacity works on models whose file is opaque. **A live `Opacity` on a model now scales the see-through parts of its file** instead of replacing their opacity.
- **Very bright light (`client/runtime/scene3d`):** very bright lights no longer turn parts of a Scene3D picture black or a wrong color. Order-independent transparency stays right under bright light too.
- **Scenes that run as an engine program (`engine`):**
  - The first mesh of a scene with `ProgramRef` was missing on WebGL2 and WebGPU. The frame left out a first vertex of 0, and the page skips a mesh without one.
  - A camera at a `z` of 0 stays there. The page used to move it to 6. **This changes how such a program looks.**
  - Meshes, labels, sprites and lines far behind the origin are drawn. The runtime took everything farther behind it than the camera stands in front of it for being behind the camera, and put labels and sprites at the wrong depth. **This changes how such a program looks.**
  - An orthographic camera draws without perspective. **This changes how such a program looks.**
  - The debugging grid of thin blue lines is gone on WebGPU, as it always was on WebGL2. **This changes how such a program looks.** Ask for the grid with `showGrid`, as in other scenes.
- **Labels that arrive after a page has started (`client/runtime`):** the first `Label` that a live command or an engine program adds to a scene now gets its place and style. It used to stay in the top left corner.

### Changed

- **Live positions of moving meshes in a turned `Group` (`scene`):**
  - A live command or timeline that sets only a position (`x`, `y` or `z`) or an angle on a mesh with `Spin` or `Drift` in a turned `Group` now moves the mesh inside the group. Before, the values counted from the world. Send the values that you would write in `Mesh.Position`, inside the group. To place the mesh in the world instead, send `scene.SetTransformCommand` with a full `scene.TransformPatch` and no `ParentMatrix`; that works as before. Still meshes and groups that are only shifted don't change.
- **Native windows open faster (`render/bundle`, `render/gpu/native`):**
  - The lit shader leaves out the parts that a scene does not use, such as clear coat, glass, area lights and environment images. On Direct3D 12 the first picture of a plain scene took 1.1 s in our test instead of 6.6 s, and 4.8 s instead of 7.0 s with every effect in use.
  - An effect that appears after the first frame is built beside the frames. Until it is ready, the renderer draws the scene without it, and `FrameStats.ShadersPending` is true. A frame that `CaptureNextFrame` asks for waits for its shaders, so a saved picture is complete.
  - `bundle.New` no longer builds the lit pipelines. The first `Frame` does, and returns their errors.
  - `gpu.BackgroundDevice` is new. On a device without it, such as the CPU renderer, a frame waits for its shaders as before.
- **Shadows only on meshes that ask for them in the native renderer (`render/bundle`):**
  - A mesh, instanced mesh or model without `ReceiveShadow` stays lit inside a shadow, as in the browser. Before, the native renderer drew every shadow on every surface, and reported the setting as ignored.
  - A program that fills `engine.RenderBundle` itself sets `ReceiveShadow` on the `RenderObject` and `RenderInstancedMesh` records that should show shadows.
- **Faster previews with SSAO or GTAO (`render/gpu/headless`):** the CPU renderer works out the position and direction of each pixel once instead of for every neighbor that looks at it. The added time falls to less than half, with the same picture. The effect needs 44 bytes more per pixel while it runs, about 90 MB at 1080p.
- **Packages that link less (`assetpipe`, `field`, `highlight`, `strictcheck`, `telemetry`):**
  - The KTX2 reader and writer moved from `render/bundle/ktx2` to `assetpipe/ktx2`, so asset tools no longer link a render package. The old import path still works and is deprecated.
  - `assetpipe/variantsel` no longer imports `scene/capability`. `FromBackendCaps` takes any value with `CapableBackends` and `DegradedFeatures`, two new methods of `capability.BackendCaps`, and the token functions take any string type. Existing calls compile unchanged.
  - `highlight` parses GSX without linking the compiler, and no longer links `net/http`.
  - The functions of `field` that took a `*hub.Hub` take any `field.Broadcaster` now, and a hub is one. A program that only decodes fields no longer links the hub server and `net/http`.
  - `telemetry.Enable` takes any `telemetry.App`, and `*server.App` is one, so `telemetry` no longer links the app server and the game stack. `App.TelemetryHost` is the new method behind it; your code has no need to call it.
- **Faster full CI runs (`.github/workflows/ci.yml`, `internal/citest`, `Makefile`):**
  - The race, CLI race, end-to-end browser and "without bundles" jobs run in more parallel shards, and the WebAssembly size and heap budgets have a job of their own. The same tests run.
  - The cache key of the compiled runtime names only the modules that the bundler links, so programs with other dependencies share one entry.
  - `make test-race RACE_SHARD=0|1|2|3` and `make test-without-bundles BUNDLE_PART=cli|other` run one share. `CLI_SHARD` of `make test-race-cli` goes to 4, and `E2E_SHARD` of `make test-e2e` to 7.
- **GoSX builds and checks projects with Go 1.27 and the Go 1.28 release candidate (`strictcheck`, `lsp`, `ir`, `hub`, `client/vm`):**
  - With Go 1.28, one package with a type error made the editor lose the types of every other package, and `gosx check` could not resolve imported types. Both now skip only the broken package. `gosx check` shows the first type error of a package there, because Go 1.28 prints no more.
  - Hub messages and island state write a byte that is not UTF-8 as `encoding/json` of the same Go version does: `\ufffd` up to Go 1.26, and the character itself since Go 1.27. JSON readers see the same text.
  - Rebuild `gosx` after you upgrade Go. A copy built with Go 1.26 cannot read what Go 1.27 or 1.28 compiles.
  - `gosx detlint` does not work with Go 1.27 or later yet. Run it with Go 1.26.
- **Mesh levels of detail (`assetpipe/meshlet`):**
  - `BuildDAG` makes coarser levels until one meshlet is left, without cracks between levels or at texture seams. Before, it stopped after a few levels. `LODError` is now a distance in the units of the mesh. Build assets for `WriteDAG` again to get this.
  - `DAGOptions.GroupSize` defaults to 16 instead of 4, and `MaxLevels` to 24.
- **`GTAO` and `SSAO` leave open floors alone in the browser (`scene`):**
  - A flat surface seen at a flat angle no longer darkens and shows no pattern, on WebGPU and WebGL2. Corners and contacts keep their shade. With `Radius: 3` and `Intensity: 2` a gray floor lost more than half of its brightness before; with the defaults it gets lighter by about 2%.
  - On WebGL2 the last row of a floor in front of a wall no longer shows as a lighter line.
  - The same line is gone from `ContactShadows` on both backends and from `SSR` on WebGL2.
- **Smaller engine and full WASM runtimes (`client/vm`, `client/wasm`):**
  - The engine runtime is 110 KiB smaller, about 36 KiB with Brotli. It no longer links the native renderer with its PNG, JPEG and GIF decoders, which it never used. `make wasm-size-budget` refuses them from now on.
- **Faster page measurements (`gosx perf budget`, `internal/pagecaps`):**
  - Measuring the HTML of a page takes less than half the time, with the same numbers.
- **`gosx dev` no longer gives the app its own port (`cmd/gosx`, `dev`):**
  - Rarely, the free port that `gosx dev` picked for the app was the one it was about to listen on itself. The app answered there for a moment, then `gosx dev` stopped with "address already in use". It now opens its own port before it starts the app. A page opened while the app starts waits for it. `gosx desktop` does the same.
  - A port that another program uses is reported before the app is built.
  - `dev.Server` has the new method `Serve`, for a listener that is already open.
- **Faster `gosx dev` and `gosx build` (`cmd/gosx`):**
  - Finding the islands of an app asks the Go tool once instead of once for each package.
  - Compressed copies of large assets are kept in the runtime cache and used again while the asset is the same. Text files are compressed in parallel.
  - The second `gosx dev` start of the documentation site takes 14 seconds instead of 77.
- **Pages with a scene or an engine load less JavaScript (`client/js`, `island`):**
  - The code of canvas boards and engine surfaces is a file of its own, `bootstrap-feature-engine-surfaces.js`. A page loads it only if it holds a board or a surface. Every other page with a scene or an engine downloads 5.8 KB less with Brotli.
  - If you copy the runtime files into your site by hand, copy the new file too.
  - If a visitor leaves a page while the first JavaScript files of that page still load, its engines and boards no longer start on the next page as well.
- **`bootstrap.js` loads the open ocean on demand (`client/js`):**
  - It is 9 KB smaller (Brotli). An app that copies runtime files by hand needs `bootstrap-feature-scene3d-webgl-ocean.js` and `bootstrap-feature-scene3d-webgpu-ocean.js` beside it for scenes with `Environment.Ocean`.
- **Faster releases (`.github/workflows`, `scripts`):**
  - The release workflow leaves out the unit and CLI tests on a commit whose newest push or manual `ci` run passed, because that run covers them. Any other commit gets them in full.
  - `scripts/check-release-ci.sh` no longer accepts a pull request run, which skips the slow jobs, as a passed `ci` run.
- **Engine programs send their frames to the page in about a quarter of the time (`client/bridge`).** The frame of 1,000 solid boxes takes 27 ms instead of 122 in a WebAssembly build.
- **Clouds (`Sky.Clouds`):** WebGPU drew a second layer of clouds over the one that WebGL2, native and the ocean's reflection have. It is gone, so the sky is clearer, stars show at night, and the clouds no longer end in a hard line at the horizon. **WebGPU skies with clouds look different now.** WebGL2 doesn't change. To get a fuller sky, raise `Coverage`.

## v0.70.0

### Security

- **Pages no longer show content that Go code of a `.gsx` file guards (`ir`, `route`, `strictcheck`, `server`):**
  - A `.gsx` component written as `func` was rendered as if only its first GSX `return` existed. `if data.signedIn { return <Account /> }` in front of `return <SignIn />` showed `<Account />` to every visitor, and `gosx check` reported nothing. Values and defaults set before the `return` were dropped in the same way.
  - After the upgrade, run `gosx build` and fix what it reports, then open each page whose conditions use Go names of its file. Delete a `dist/static` that an older version wrote, and remove the pages from Redis and from any CDN: these copies can still hold the guarded markup.
  - Such a component now fails to render, with an error that names the file, the line and the column. `gosx check`, `gosx build`, `gosx export` and `gosx dev` report every skipped statement.
  - A page also fails when what it would show is unknown: a `return` that is not directly an element or a fragment; a bound component that returns an error; an expression that cannot run, or a bound function that returns an error, where the value decides something; or a tag with children that names Go code of the file or of another `.gsx` file of the folder, or a member such as `<ui.Guard>`, when nothing binds it. Where a value is only shown, as in `{Helper()}`, it is now an error in development and unchanged in production. `docs/expressions.md` has the rules.
  - `gosx check` also reports `func init` and `var _ = f()` in a `.gsx` file, which never ran; an island that reads a Go name of its file; and a built-in tag, such as `<Link>`, that a `func` component of another file of the folder takes.
  - Outside development, a streamed section whose file cannot be read, compiled or rendered shows a general sentence instead of a file path. The reason is in the log. Pages of the file router with a status of 500 or higher are sent with `Cache-Control: no-store`.
- **Markup that a page leaves out no longer reaches the visitor another way (`server`, `route`, `island`, `hydrate`):**
  - A guard component leaves out its children when the visitor may not see them. The page still sent what those children had registered while they rendered: the content of streamed sections (`ctx.Defer`), and the props and addresses of islands, surfaces, 3D scenes, videos and workers, in the page manifest and in preload links. The same happened when a page or a layout failed after such a part had rendered.
  - A page now sends only what its markup holds. A section whose placeholder is not in the page does not run. With `server.HTMLResponse.StreamShell` and a `BodyFunc` it may run, because sections start before the body is known, but its content is not sent.
  - An error answer no longer carries the metadata, head elements, body attributes, hubs, scripts and controllers that the failed page or layout had registered since its `Load` began. Those of the layouts around it stay.
  - A hub, script or head element that Go code registers is still sent when a guard drops the markup beside it. Check access in `Load` before you register it.
  - After the upgrade, delete a `dist/static` that an older version wrote, and remove the pages from Redis and from any CDN.
- **Known vulnerabilities in dependencies (`go.mod`):**
  - GoSX called vulnerable code in four modules. This release uses fixed versions: `golang.org/x/net` v0.64.0, `golang.org/x/image` v0.45.0, `github.com/andybalholm/brotli` v1.2.7 and `github.com/gobwas/ws` v1.5.0. Build with Go 1.26.12 or newer, because the standard library had known vulnerabilities too.
  - The new HTML parser changes a little of what `content` renders: a repeated attribute is dropped, a NUL byte becomes U+FFFD, and `<select>` keeps more elements. A link or image address with U+FFFD in it is removed.

### Breaking

- **The engine benchmark left the repository (`perf/scene3d_bench`):**
  - The Go package, the browser runner that compared GoSX with other engines, and `docs/scene3d-benchmarks.md` are gone. The package was `internal-use` and has no replacement. For frame times of an app, read `scene.Surface.FrameStats`.
- **Code before the final `return` of a `func` component is an error (`ir`, `route`, `strictcheck`):**
  - This applies to pages, layouts, error pages and components that the server renders from `.gsx`, and to islands, which may still declare signals, computed values and handlers there. `gosx build` lists every place in an app, and `gosx check` those of one folder. Neither knows what a page binds at run time.
  - Compute values in `Load` or pass them through `Bindings`, and choose between two pieces of markup with `<If when={...}>` inside one `return`. A local that repeats a bound value can be deleted.
  - A file that `gosx compile` turned into Go runs all of its code. Bind a component of it through `route.FileModuleOptions.Bindings`, or call its `Page` from your own `route.FileModuleOptions.Render` function, which takes the route context, the page and the data.
  - A bound Go component whose parameters do not fit the attributes of its tag fails the page. Before, the page showed a placeholder. Text, numbers and lists no longer count as `true` for a `bool` parameter. A `bool` field of a props struct still takes them as a condition does.
- **Names and tags on server pages (`route`):**
  - A Go parameter of a `func` component takes the attribute of its name, as `item={x}` sets `item`; without one it reads the page's value of that name, and when neither exists, reading it is an error.
  - On a page or layout written as `func`, `props` holds nothing, so reading it is an error unless `Bindings` provide it.
  - `route.RenderProgramComponent` passes `ProgramRenderEnv.Props` to a `func` component as `props`. Before, it ignored them, so `<If when={!props.Banned}>` was always true.
  - A Go name of the file wins over the page's built-in names, such as `data` and `user`, so a package called `user` is not the signed-in user; `Bindings` still win over it.
  - A file that declares `true`, `false` or `nil` is refused, because page expressions always read the literals.
  - A function read without its call is an error when it is a condition, an operand of `!`, `&&` or `||`, or compared with anything but `nil`.
  - An empty struct that a bound function returns with `false` counts as a missing value. In a condition, an error that is the only result fails unless it is `nil`, and three or more results always fail.
  - The arguments of built-in methods, the bodies of `filter` and `find`, and an index decide something too.
  - A component keeps its meaning over a built-in tag of its name, but inside a `func` component its own name means the built-in, so `func Link` can use `<Link>`; components nested without end fail the page.
  - `<Slot>` and `<Outlet>` stay layout tags, unless the layout's file declares a `component` of that name.
  - The tag of an engine (`//gosx:engine`) is a placeholder that does not run the engine's code, so content inside it fails the page.
  - A component that Go code renders from `route.LoadFileProgram` finds the components of the other `.gsx` files in its folder, as a page does. When one of those files cannot be read, a tag that no other file declares fails the page.
  - When no component is called `Page` (or `Layout`; or `NotFound`, `NotFoundPage`, `Error` or `ErrorPage` in those files), the first component is the page, and the file is refused if any of its components is refused.
- **Engines without an element (`server`, `island`):**
  - An engine that Go code registers with `ctx.Engine` or `Runtime().Engine`, and that draws into an element, is sent only when the page holds the node that the call returned or an element with the engine's `MountID`. Before, a script could add that element later. Put an empty element into the page instead. Workers that Go code registers need none.
- **Go 1.26.0 (`go.mod`, `gosx`):**
  - The fixed dependencies need Go 1.26.0. Run `go mod tidy` after the upgrade; it sets the `go` line of your module.
  - `gosx.MinGoVersion` now reads `1.26.0` instead of `1.26`. Update any string comparison with the old value.
- **Hubs and rooms on several servers (`hub`, `room`):**
  - `hub.ClientInfo` and `room.Config` have new fields, so unkeyed literals no longer compile.
  - With an `OwnershipStore` that is also a `room.RoomDirectory`, room resume tokens have the form `CODE.hex`. A token from an older server is refused, and the player joins as new.
  - A room renews its lease in the background when servers share such a store over a network, and `Room.Close` can then return before the lease is released.
- **Scene settings that hold slices (`scene`):**
  - `scene.FoliageField`, `scene.GPUDriven`, `scene.GPUDrivenConfig`, `scene.SelenaPostChainConfig` and `scene.WaterWakesConfig` now hold slices, so `==` and map keys no longer compile. Compare with `reflect.DeepEqual`.
- **Scene settings written as JSON (`scene`):**
  - `scene.GPUDrivenBatch`, `scene.GPUDrivenLODLevel`, `scene.WaterCaustics`, `scene.WaterWakeConfig` and `scene.WaterWakeEmitter` now encode to lowerCamel JSON keys and leave out most zero values. Code that reads the old Go field names from this JSON must use the new keys. Decoding old JSON still works.
  - `scene.VisBufferConfig` no longer writes or reads `hiZOcclusion` and `forwardFallback`, which have no effect.
  - `scene.ElioSynthConfig` always writes `generateMips`, `normalMap` and `ormMap`, also when they are false. The browser turns a missing one on.
  - `scene.FloatingOriginConfig` always writes `shiftThreshold`, `hysteresis` and `snapToCell`, also when they are zero or false. The browser uses its own default for a missing one.
- **Motion settings (`motion`, `scene`):**
  - `motion.Track` has the new field `Loop`, so unkeyed literals no longer compile.
  - In a transition state, a `Position`, `Rotation`, `Spin` or `Drift` that you set now replaces all three components. Before, a zero component kept the node's value. In `Scale`, zero still keeps it.
  - `scene.Spin` with a `Speed` and no `Period` now loops after one full turn instead of after 4 seconds.
  - Rotation and scale tracks of animation clips now play in mounted scenes. A rotation track holds three Euler or four quaternion values per key.
- **Post effects (`scene`):**
  - `scene.CustomPost` without a `Material` is a validation error now. Before, it drew nothing.
- **Selena and custom materials (`scene`):**
  - A name in `SelenaMaterialOptions.Uniforms` that the material does not declare is an error now, and the message lists the declared names. Before, the value was dropped.
  - A surface material rejects `Standard.NormalScale`, `Standard.OcclusionStrength` and unknown `SelenaSurfaceV3Options.Hooks` keys, which had no effect. A `SelenaMipStream` on another kind of material is an error too.
  - A `CustomMaterial` with a nil `Wireframe` draws solid. Before, it drew lines and its shader never ran. Set `Wireframe: scene.Bool(true)` for lines.
- **Lights and hair (`scene`):**
  - `scene.HairSSSConfig` holds a slice now, so values cannot be compared with `==`. When you set one of its effects, only the effects you set run.
  - `scene.AreaLight` always writes `position`, also at the origin.
  - Point and spot lights without a `Range` have no limit. Before, the browser stopped them after 6.5 units. Set `Range: 6.5` for the old reach.
  - A ranged point or spot light follows its `Decay`. A light that sets both looks different unless `Decay` is 2.

- **Camera and fog settings written as JSON (`scene`):**
  - `scene.IRCamera` always writes `x`, `y`, `z`, `rotationX`, `rotationY` and `rotationZ`, also when they are zero. An `IRCamera` with only a field of view, in a command that you build yourself, now moves a mounted camera to the origin; `scene.SetCameraCommand` always did. To change one value of a live camera, send a map with that value.
  - `scene.PresentationPeriod` leaves out `hour`, and `scene.VolumetricFogConfig` leaves out `sunColor`, when they are not set.
- **Preset materials (`scene`):**
  - `FlatMaterial`, `GhostMaterial`, `GlassMaterial`, `GlowMaterial` and `MatteMaterial` with a nil `Wireframe` draw solid. Before, the browser drew lines. Set `Wireframe: scene.Bool(true)` for lines.
- **Path tracer settings (`scene`):**
  - `scene.PathTracerConfig` always writes `restirDI`, `restirGI` and `svgf` to JSON. A config with only `Enabled` now runs without them, as its Go values say. Before, the browser turned all three on. Set them to `true` for a less noisy picture.
  - `scene.GIConfig` and `scene.PathTracerConfig` no longer add a sun and a sky of their own. A scene that relied on them gets darker: add a light or `Environment` colors.

### Upgrading from v0.69.1

What this release means for your code, with the code before and after. `v0.69.2` was never published, so what its section further down says is new for you too.

1. Still on v0.69.1, run `go vet ./...` and name the fields of every struct literal that it calls "unkeyed". Everything marked "works on v0.69.1 too" can also be done before the upgrade.
2. Run `go get m31labs.dev/gosx@v0.70.0`, `go mod tidy` and `go install m31labs.dev/gosx/cmd/gosx@v0.70.0`. With a `go.work` file, also run `go work use`. You need Go 1.26.0 or newer.
3. Run `gosx build` and fix what it reports, then open the pages in development. See "Errors that are new" below.
4. Remove the `dist/static` that v0.69.1 wrote from your servers, and your pages from Redis and from any CDN. These copies can still show content that your code hides from a visitor. Keep the new one: `gosx build` replaces the whole `dist` folder. See **Security** above.
5. Search your code for the names below. The compiler finds only the first two groups.
6. Look at your 3D scenes in a browser with WebGPU and in one without it.

#### Values that can no longer be compared

`scene.FoliageField`, `scene.GPUDriven`, `scene.GPUDrivenConfig`, `scene.HairSSSConfig`, `scene.SelenaPostChainConfig` and `scene.WaterWakesConfig` hold a slice now. You are affected if you compare two of them with `==`, use one as a map key, or keep one by value in a struct that you compare. The build stops at each place, except where the values sit in an `any`: there, `==` panics at run time. Pointers to them compare as before.

```go
// Before (no longer compiles)
if a == b {
	return
}

// After (works on v0.69.1 too)
if reflect.DeepEqual(a, b) {
	return
}
```

For a map key, use the fields that matter to you:

```go
// Before (no longer compiles)
meshes := map[scene.FoliageField]string{}

// After (works on v0.69.1 too)
type patch struct {
	blades int
	size   float64
}
meshes := map[patch]string{}
```

#### Struct literals without field names

Many structs have new fields, and `go vet` from step 1 finds every literal that would stop compiling. The small ones are `hub.ClientInfo`, `island.PerfAssetOptions`, `motion.Track`, `scene.ElioVFXConfig`, `scene.FoliageConfig`, `scene.GPUDriven`, `scene.GPUDrivenConfig`, `scene.Group`, `scene.HairSSSConfig`, `scene.InstanceStreamFrame`, `scene.OpticsConfig`, `scene.PlanarReflectorConfig`, `scene.QualityRung`, `scene.SelenaEffectConfig`, `scene.SelenaPostChainConfig`, `scene.TonemapIR`, `scene.WaterWakeEmitter` and `scene.WaterWakesConfig`. The fields of `scene.VisBufferConfig` have a new order.

```go
// Before (no longer compiles)
client := hub.ClientInfo{"ada", time.Time{}, nil}
frame := scene.InstanceStreamFrame{batchID, revision, scene.InstanceStreamTransform, count, matrices}

// After (works on v0.69.1 too)
client := hub.ClientInfo{ID: "ada"}
frame := scene.InstanceStreamFrame{BatchID: batchID, Revision: revision, Kind: scene.InstanceStreamTransform, Count: count, Data: matrices}
```

#### The minimum Go version

`gosx.MinGoVersion` is `"1.26.0"` instead of `"1.26"`. You are affected if you compare it as text, or build a file or an image name from it.

```go
// Before (false now)
supported := gosx.MinGoVersion == "1.26"

// After (works on v0.69.1 too)
supported := version.Lang("go"+gosx.MinGoVersion) == "go1.26" // import "go/version"
```

#### JSON that your own code reads

Skip this if only GoSX reads your scenes. It matters if you marshal these types yourself, for a TypeScript client, a stored file or a golden test. Go code that unmarshals into the same types needs no change: old and new files load in both releases.

| Type in `scene` | v0.69.1 wrote | Now |
|---|---|---|
| `GPUDrivenBatch` | `Name`, `LODs`, `MaxInstances`, `HiZOcclusion`, `SubgroupCulling`, `SABTransformRing`, `SortByDepth` | `name`, `lods`, `maxInstances`, `hiZOcclusion`, `subgroupCulling`, `sabTransformRing`, `sortByDepth` |
| `GPUDrivenLODLevel` | `MeshID`, `MaxDistance`, `MinScreenRadius`, `IndexCount`, `FirstIndex`, `BaseVertex` | `meshId`, `maxDistance`, `minScreenRadius`, `indexCount`, `firstIndex`, `baseVertex` |
| `WaterWakeConfig` | `Resolution`, `WorldSize`, `WaveSpeed`, `Damping`, `FoamDecay`, `BoundaryDamping`, `MaxEmitters`, `Caustics` | `resolution`, `worldSize`, `waveSpeed`, `damping`, `foamDecay`, `boundaryDamping`, `maxEmitters`, `caustics` |
| `WaterCaustics` | `Depth`, `IORRed`, `IORGreen`, `IORBlue`, `Absorption`, `Intensity`, `MaxIntensity` | `depth`, `iorRed`, `iorGreen`, `iorBlue`, `absorption`, `intensity`, `maxIntensity` |
| `WaterWakeEmitter` | `X`, `Z`, `DirectionX`, `DirectionZ`, `Speed`, `Strength`, `Width`, `Foam` | `x`, `z`, `directionX`, `directionZ`, `speed`, `strength`, `width`, `foam` |
| `ElioSynthConfig` | `generateMips`, `normalMap`, `ormMap` when true | always |
| `FloatingOriginConfig` | `shiftThreshold`, `hysteresis`, `snapToCell` when set | always |
| `PathTracerConfig` | `restirDI`, `restirGI`, `svgf` when true | always |
| `HairSSSConfig` | `hairMarschner`, `subsurface`, `ltcAreaLights` when true | all three as soon as one is true |
| `IRCamera` | `x`, `y`, `z`, `rotationX`, `rotationY`, `rotationZ` when not 0 | always |
| `AreaLight` | `position` when not at the origin | always, but a coordinate that is 0 is still left out of it |
| `PresentationPeriod` | `hour` always | `hour` when set |
| `PresentationView` | in `camera`, the values that are set | the whole camera, or `{}` for a view without a `Camera` |
| `VolumetricFogConfig` | `sunColor` always | `sunColor` when set |
| `VisBufferConfig` | `hiZOcclusion`, `forwardFallback` when true | neither, and it does not read them; both fields have no effect |

In the first five types, a value that is zero is left out now, except `name`. So use the new key with a default, and test a switch by its value, not by whether the key is there:

```ts
// Before
const limit = batch.MaxInstances;
const denoise = "svgf" in pathTracer;
const hour = period.hour;
const [r, g, b] = fog.sunColor;

// After (reads the JSON of both releases)
const limit = batch.maxInstances ?? batch.MaxInstances ?? 0;
const denoise = pathTracer.svgf === true;
const hour = period.hour ?? 0;
const [r, g, b] = fog.sunColor ?? [1, 0.95, 0.85];
```

#### Switches that you now have to set

In these types, a switch that you left out used to count as on. Now it is off, as its Go value says.

- `scene.PathTracerConfig` with only `Enabled` gives a noisier picture than with its three switches set.
- `scene.HairSSSConfig` with only `Enabled` still runs everything. As soon as you set one effect, the others are off, and without `LTCAreaLights` the lights in `Environment.AreaLights` are not drawn, also on WebGL2.
- `scene.FloatingOriginConfig` did not change the picture before. It works now, and only snaps to its cells when `SnapToCell` is set.
- `scene.ElioSynthConfig` made textures that no material could show. A material can now name one with `scene.SynthTexture`.

```go
// Before
env.PathTracer = &scene.PathTracerConfig{Enabled: true}
env.HairSSS = &scene.HairSSSConfig{Enabled: true, Subsurface: true}
env.FloatingOrigin = &scene.FloatingOriginConfig{Enabled: true}
env.ElioSynth = &scene.ElioSynthConfig{Enabled: true}

// After (works on v0.69.1 too)
env.PathTracer = &scene.PathTracerConfig{Enabled: true, ReSTIRDI: true, ReSTIRGI: true, SVGF: true}
env.HairSSS = &scene.HairSSSConfig{Enabled: true, Subsurface: true, HairMarschner: true, LTCAreaLights: true}
origin := scene.DefaultFloatingOriginConfig()
env.FloatingOrigin = &origin
env.ElioSynth = &scene.ElioSynthConfig{Enabled: true, GenerateMips: true, NormalMap: true, ORMMap: true}
```

`scene.ElioVFXConfig` ran ribbons, cloth, depth collision and a floor at y = 0 that nobody asked for. For all of them, set `RibbonTrails`, `XPBDCloth`, `DepthCollision` and `Floor: scene.Float(0)`. `Floor` is new.

#### Cameras

- A `Z` of 0 beside another `X` or `Y` used to become 6. The camera now stands where you put it. A position that is zero throughout still means 6.
- An `scene.IRCamera` that you put into a command yourself moves the camera to the origin when it holds only a field of view. `scene.SetCameraCommand` with an `IRCamera` always did that. To change one value, send a map.
- A `scene.PresentationView` with a `Camera` sets the whole camera. What you leave out of that `Camera` becomes 0, or its default: perspective, `FOV` 75, `Near` 0.05, `Far` 128, `Zoom` 1. Before, the camera on the page kept its value. A view without a `Camera` still leaves the camera alone.
- A `scene.PresentationPeriod` without an `Hour` no longer jumps to midnight in a scene with a `DayCycle`. For midnight, write a very small hour. On v0.70.0 that is `scene.Zero`.
- An empty `&scene.OrthographicCamera{}` is used now. Leave it nil for the perspective `Camera`.

```go
// Before
props.Camera = scene.PerspectiveCamera{Position: scene.Vec3(0, 10, 0)} // stood at (0, 10, 6)
zoom := scene.Command{Kind: scene.CommandSetCamera, Data: scene.IRCamera{FOV: 40}}
view := scene.PresentationView{ID: "close", Camera: scene.IRCamera{FOV: 40}}
night := scene.PresentationPeriod{ID: "night"}

// After (works on v0.69.1 too)
props.Camera = scene.PerspectiveCamera{Position: scene.Vec3(0, 10, 6)}
zoom := scene.SetCameraCommand(map[string]any{"fov": 40})
view := scene.PresentationView{ID: "close", Camera: scene.IRCamera{Kind: "perspective", X: 1, Y: 2, Z: 8, FOV: 40, Far: 2000}}
night := scene.PresentationPeriod{ID: "night", Hour: 1e-9}
```

#### Motion

Several motion settings did nothing in a browser and work now. If a scene moves that should stand still, remove the setting.

- `scene.Spin` turns its group, and its clip lasts one full turn. Set `Period: 4` for the old length.
- Clips with a `rotation` or `scale` channel move their targets, and `FloatBehavior` and `OrbitAround` do too. If the child of such a behaviour has the ID of the behaviour itself, it now moves twice as far: give it another ID.
- `Transition.Out` and `OutState` play when a command removes a node. `Transition.In` plays from its beginning; before, page loading could use it up.
- `Loop` and `Duration` of a `scene.MaterialUniformAnim` act. A `Duration` shorter than the last of `Times` cuts the animation.
- In an `InState` or `OutState`, `Position`, `Rotation`, `Spin` and `Drift` replace all three components.

```go
// Before: starts at (3, 5, 2)
card := scene.Mesh{
	Position:   scene.Vec3(3, 0, 2),
	InState:    &scene.MeshProps{Position: &scene.Vector3{Y: 5}},
	Transition: scene.Transition{In: scene.TransitionTiming{Duration: time.Second}},
}

// After (works on v0.69.1 too)
card := scene.Mesh{
	Position:   scene.Vec3(3, 0, 2),
	InState:    &scene.MeshProps{Position: &scene.Vector3{X: 3, Y: 5, Z: 2}},
	Transition: scene.Transition{In: scene.TransitionTiming{Duration: time.Second}},
}
```

The `Children` of a mesh that has an ID, or that moves by itself, follow its position and rotation. If your code moves the mesh and its children, the children now move twice: send only the transform of the mesh, or make them siblings. Two meshes with the same ID that both have `Children` stop the scene from mounting. `scene.Compile` finds such IDs on both releases.

```go
// Before: the app moved both
body := scene.Mesh{ID: "body", Position: scene.Vec3(1, 0, 0), Children: []scene.Node{
	scene.Mesh{ID: "wheel", Position: scene.Vec3(0, 2, 0)},
}}
props.Graph = scene.NewGraph(body)

// After, for code that still moves both (works on v0.69.1 too)
body := scene.Mesh{ID: "body", Position: scene.Vec3(1, 0, 0)}
wheel := scene.Mesh{ID: "wheel", Position: scene.Vec3(1, 2, 0)}
props.Graph = scene.NewGraph(body, wheel)
```

Two commands replace what they name instead of adding to it. In `scene.SetInstancedMeshesCommand`, a batch that names only its transforms becomes a default cube. `scene.SetEnvironmentCommand` with a `scene.EnvironmentIR` or a `scene.IREnvironment` switches off what you leave out, such as the ambient light. Send everything, or change single values like this:

```go
// Before
move := scene.SetInstancedMeshesCommand([]scene.InstancedMeshIR{{ID: "trees", Count: count, Transforms: transforms}})
fog := scene.SetEnvironmentCommand(scene.EnvironmentIR{FogDensity: 0.02})

// After (works on v0.69.1 too)
move := scene.Command{Kind: scene.CommandSetInstancedMeshes, Data: map[string]any{
	"instancedMeshes": []scene.InstancedMeshIR{{ID: "trees", Count: count, Transforms: transforms}},
}}
fog := scene.SetEnvironmentCommand(map[string]any{"fogDensity": 0.02})
```

#### Scenes that look different

The last column keeps the old picture. It works on v0.69.1 too, unless it says "after the upgrade".

| Shapes and materials | Now | For the old picture |
|---|---|---|
| A `Mesh` without a `Texture` whose `CustomMaterial`, `FlatMaterial`, `GhostMaterial`, `GlassMaterial`, `GlowMaterial` or `MatteMaterial` sets no `Wireframe` | It is filled. Before, the browser drew only lines, or a fill with lines on it for a `BufferGeometry`. Selena materials were filled already | `Wireframe: scene.Bool(true)`. For a `BufferGeometry`, also add a second mesh for the fill |
| `Wireframe: scene.Bool(true)` on a `BufferGeometry` or an `InstancedMesh` | Only edges. Before, `BufferGeometry` had edges and a fill, and `InstancedMesh` ignored the setting | Add a second mesh for the fill; remove `Wireframe` from the instanced mesh |
| A surface seen from behind: a plane from below, a room from inside, the far side of glass | Hidden, on WebGL2 for every mesh and on both renderers for see-through ones | `DoubleSided: scene.Bool(true)`. `StandardMaterial` and `CustomMaterial` have it. The presets, such as `GlassMaterial`, do not, so use a `StandardMaterial` there |
| `FlatMaterial` on WebGL2 | Its own color, whatever the light, as on WebGPU | `MatteMaterial`, which the light changes on WebGPU too |
| `LineDashedMaterial` | Shows its gaps | `LineBasicMaterial` |
| Colors such as `red`, `hsl(…)` or `#rrggbbaa` | Work everywhere. Before, they gave white or the default color | Write the color you saw as `#rrggbb` |
| `CylinderGeometry` with one radius | A cone | `0.6` for the other radius |
| `PlaneGeometry` in an `InstancedMesh` | Uses `Height` | `Height: 1.2` |
| `TorusKnotGeometry` without segment counts | 128 by 16 segments | `TubularSegments: 16, RadialSegments: 32` |
| `SphereGeometry` with fewer than 6 or more than 128 `Segments` in a `Mesh` | Uses 3 to 256, as an `InstancedMesh` did before | `Segments: 6` or `128` |
| `Transmission` on WebGPU | Shows the scene behind the glass | None |
| `ComputeParticles` whose `Material` sets no `SizeEnd` or no `OpacityEnd` | Keep their size and opacity. Before, they went to size 1 and opacity 1 | `SizeEnd: 1, OpacityEnd: 1` |
| Splats with `Opacity`, `Tint`, `PointScale`, `SHDegree`, `ClipMin`, `ClipMax` or `ParentNode` | Use them. Before, they did nothing | Remove them |

| Lights and shadows | Now | For the old picture |
|---|---|---|
| `PointLight` or `SpotLight` without a `Range` | No limit. Before, it ended after 6.5 units | `Range: 6.5`, and no `Decay` |
| `PointLight` or `SpotLight` with a `Range` and a `Decay` other than 2 | Uses the `Decay` | Remove `Decay` |
| `RectAreaLight` with a `Range` or a `Decay` | Uses them | Remove both |
| A light `Intensity` above 6; `AmbientIntensity`, `SkyIntensity` or `GroundIntensity` above 4; `EnvIntensity` above 8; a `Range` above 256 | Used as written | Write the limit |
| Code that scales what `scene.LightRig` returns | The numbers are 6 instead of 18 to 80 | Set the value you want |
| `CastShadow` on a `PointLight` | Casts a shadow | Remove it |
| `Environment.Terrain` with a light that casts shadows | The ground casts shadows too | `CastShadow: scene.Bool(false)` on the terrain |
| A shadow without a `ShadowBias` | 0.005, or 0.00002 for a spot light. Before, 0 | `ShadowBias: 1e-30` |
| `Environment.VSM` on WebGPU | Changes ordinary drawing, with hard edges unless the light has a `ShadowSoftness` | Remove `VSM` |
| `scene.ContactShadow` | Lies flat, has a soft round edge, and shows without an `Opacity`. Before, it stood upright, had hard edges, and was invisible without an `Opacity` | Remove one that sets no `Opacity`. If you turned it by adding to `Rotation`, set `Rotation = scene.Euler{}` instead |
| `scene.MirrorFloor` | Lies flat, with a roughness of 0.06 when you set none. Before, it stood upright, with 0.02 | `Roughness: 0.02`. If you turned it by adding to `Rotation`, set `Rotation = scene.Euler{}` instead |
| `DayCycle` with sky, fog, environment light or sun colors of your own | Scales them. Before, it replaced them | Leave them out |
| `DayCycle` without a physical sky | Works | Remove `DayCycle` |
| `VolumetricFog` without a `SunDirection`, under a physical sky | Follows the sun of the sky | `SunDirection: [3]float64{0.42, 0.56, -0.71}` |

| Post effects and output | Now | For the old picture |
|---|---|---|
| `PostFX` without a `Tonemap` or `CustomPost`, or `VolumetricFog` or `Haze` without `PostFX`, where `Environment` sets neither `ToneMapping` nor `Exposure` | As bright as without effects. Before, much too dark | Take back what you brightened. To see the new brightness on v0.69.1, set `ToneMapping: "aces"` |
| `Bloom` on WebGL2, except with `Mode: "mip"` | The glow is a bit over a third as wide | After the upgrade, 2.8 times your `Radius`, or `Radius: 14` if you set none. This also widens the glow on WebGPU |
| `SSAO` | Darkens only ambient light. Before, all light | A higher `Intensity`, up to 2, after the upgrade |
| `GTAO`, `SSR`, `WBOIT` and `VolumetricFog` on WebGL2 | Draw | Remove them, which removes them on WebGPU too |
| `SSR` and `GTAO` on WebGPU | `SSR` shows clear reflections. Before, they were hardly visible. `GTAO` no longer darkens open flat surfaces | A lower `Intensity` for `SSR`, after the upgrade |
| `GodRays` without a physical sky | Come from the first directional light | Remove them |
| `Tonemap` with `scene.TonemapGT` and no `Contrast` | Contrast 1. Before, almost grey | None |
| `WithFlagshipPipeline` | Lens glare instead of `Bloom`, and mirror, studio light, area lights, `GTAO`, `SSR` and shadow maps that act | `WithFlagshipEDR(0)`, `WithFlagshipRadianceCascades(false)`, `WithFlagshipSelenaPost(false)`, `WithFlagshipVSM(false)` and `WithFlagshipPlanarMirror(false)`. Then, in the `scene.Props` you get, set `Environment.StudioIBL` and `Environment.AreaLights` to nil and take `GTAO` and `SSR` out of `PostFX.Effects` |
| Post effects, `ToneMapping` or `Exposure` on WebGL2 | Smooth edges, for about 100 MB more GPU memory at 1920x1080 | `MSAASamples: 1`, which turns smooth edges off on WebGPU too |
| `WebGPUColorSpace: "display-p3"` | Colors match other screens. Before, they were too strong | None |
| `CanvasAlpha: scene.Bool(false)` on WebGPU | The page no longer shows through | `WebGPUAlphaMode: "premultiplied"` |
| `AutoQualityGovernor` | All fields act, and its `TargetFrameMS` wins over `AdaptiveTargetFrameMS` | Set only the two cooldowns |

Two groups draw for the first time, so there is no old picture to keep:

- `Environment.GI`, `PathTracer`, `AreaLights`, `HairSSS` and `ElioVFX` made a WebGPU scene fall back to WebGL2, which has none of them in v0.69.1. Such a scene now stays on WebGPU. `AreaLights` now light the scene on WebGL2 too. Global illumination and the path tracer bring no sun or sky of their own. They use the lights, the light probe and the ambient, sky and ground colors of your scene, and the path tracer also uses its environment map. A scene that sets none of these gets the default light, but only if it also sets no `LightModel`, `ToneMapping`, `Exposure` or fog. Otherwise it is dark.
- `Foliage`, `FrameGraph`, `GPUDriven`, `Optics`, `PlanarReflector`, `RadianceCascades`, `SWRaster`, `SelenaEffect`, `SelenaPostChain`, `StudioIBL` and `WaterWakes` in `Environment` were ignored. They act on WebGPU now. Remove the ones that you do not want to see.

On WebGL2, terrain, more than eight lights, crowd colors and the second texture coordinate set of occlusion and emissive maps draw again, and skinned, detail-mapped and Selena materials lose a white sheen. On WebGPU, static models use that second set too. Before, they used the first one. Take out what you added to make up for these, such as a second floor. A still scene with `TAA` draws 40 more frames after a change, and one with splats stops drawing once they are loaded. This matters to tests that count frames or compare screenshots.

#### Errors that are new

- A `scene.CustomPost` without a `Material` is an error from `scene.Compile` and on `.gsx` pages. Before, it was left out. Add the effect only when you have its material.
- A name in `SelenaMaterialOptions.Uniforms` that the material does not declare is an error. So are `Standard.NormalScale`, `Standard.OcclusionStrength` and unknown `Hooks` keys on a surface material. They had no effect, so remove them. Code under a known hook key runs now.
- An expression on a `.gsx` page that cannot run, such as a method that does not exist, is an error. Before, it showed nothing. Set `GOSX_ENV=production` on your servers: without it, a server counts as development, and each such expression fails its page. In production, a page fails only where the value decides something, as in `<If when={...}>`.
- `gosx scene` and `schema.ValidateJSON` report an unknown `CullBackend`, and `Attributes` with more than 4 numbers per instance.

```go
// Before
props.PostFX.Effects = []scene.PostEffect{scene.CustomPost{Name: "glow", Material: glow}}

// After (works on v0.69.1 too)
if glow != nil {
	props.PostFX.Effects = []scene.PostEffect{scene.CustomPost{Name: "glow", Material: glow}}
}
```

In a `.gsx` page, layout or component written as `func`, everything has to stand in the last `return`. Only an island may still declare its signals, computed values and handlers before it. `gosx build` finds the places. The second form below works on v0.69.1 too:

```gsx
// Before: v0.69.1 showed "Welcome back" to every visitor
func Page() Node {
	if data.signedIn {
		return <p>Welcome back</p>
	}
	return <p>Please sign in</p>
}

// After
func Page() Node {
	return <>
		<If when={data.signedIn}><p>Welcome back</p></If>
		<If when={!data.signedIn}><p>Please sign in</p></If>
	</>
}
```

A `func` page that reads `props` also fails, but only when it is opened. In production it fails only where the value decides something, and a value that is only shown stays empty, as before. Read `data` instead.

#### Pages and the files they load

This applies to every app:

- An engine that Go code registers, and that draws into an element, needs that element in the page: return the node of `ctx.Engine`, or an element with the engine's `MountID`. Without it, the engine does not start, and nothing reports it. Workers need none.
- Nearly every page with a 3D scene has one more inline script. A Content-Security-Policy that allows neither a nonce nor `'unsafe-inline'` for scripts blocks it. The scene still loads, only a little later.
- A 3D page can fetch the list `scene3d-chunks.<hash>.json` from the place of the runtime files, so `connect-src` must allow it.

Pages that GoSX serves, builds or exports get the new files by themselves. The rest applies if your own server, proxy or CDN hands out files from `/gosx/`:

- Deploy all `bootstrap*.js` files and all of `/gosx/assets/runtime/` of this release together with the server, and allow the names by pattern. There are 14 new `bootstrap` files, and orbit controls, picking, transitions and overlays now depend on some of them. A missing one leaves its feature out and is named in the browser console. In `/gosx/assets/runtime/`, `navigation-loader` and `islands-managed` are new, and ordinary pages load them.
- A CDN must also serve `scene3d-chunks.<hash>.json`.
- On a page whose script tags you wrote yourself, the runtime looks for the new files at `/gosx/bootstrap-feature-scene3d-<name>.js`, also when `bootstrap.js` comes from elsewhere. For another place, set `data-gosx-scene3d-<name>-url` on the tag with `data-gosx-script="feature-scene3d"`, or on the one with `data-gosx-script="bootstrap"` if the page has only that. `xr`, `xr-session` and `offscreen-worker` have no default place, so set the attribute for them if you use them. Older files that needed the attribute on v0.69.1, such as `splat` or `gi`, still need it.

### Added

- **Instanced meshes with their own shaders (`scene`):**
  - An `InstancedMesh` now draws a Selena material or a custom mesh shader, once per instance, on WebGPU and WebGL2. The shader reads each `Attributes` stream by its name, and `Colors` as `instanceColor`.
  - A batch can hold lines: a `LinesGeometry` draws one set of lines per instance.
  - `CullBackend` takes `"webgpu"`, `"cpu"` or `"none"`. Validation reports any other name, and streams with more than 4 numbers per instance.
- **Smaller instance streams (`scene`, `client/runtime/scene3d`):**
  - `InstanceStreamFrame.SetQuantizedTRS` packs an instance into 20 bytes instead of 64 or 80: position, rotation, scale and colour, each rounded within a stated limit. On WebGPU with `GPUDriven`, the packed records also stay on the GPU. Other renderers unpack them on the CPU. See `docs/browser-services.md`.
- **Dashed lines (`scene`):**
  - WebGPU and WebGL2 now draw `LineDashedMaterial` with its gaps. WebGL2 drew solid lines, and a scene with dashes could not use WebGPU.
- **Material animations on scene tags (`route`, `scene`):**
  - `Mesh.SpreadProps` and `InstancedMesh.SpreadProps` keep `MaterialAnims`, so they play on a page. The record needs an `id`.
- **Scene3D render checks (`internal/scene3dgate`, `internal/webgpulimits`):**
  - `make test-js` now fails when a shader or a bind group layout needs more than the WebGPU core limits allow, or when code uses an optional GPU feature without checking for it. Known cases sit on a list that can only shrink.
  - `TestScene3DReferenceGate` compares two renders of a scene on a real GPU: image difference, cracks, shimmer, frame time and WebGPU errors. See "Reference-render gates on a real GPU" in `docs/scene3d-image-quality.md`.
- **Native desktop GPU (`render/gpu/native`):**
  - A new module opens a window on Windows, macOS or Linux (X11) and gives `render/bundle` a GPU device in it, through Direct3D 12, Metal or Vulkan. It needs no C compiler. It refuses a software driver unless the caller allows one. Intel Macs are not supported yet. See `examples/native-webgpu`.
- **The native renderer reports what it does not draw (`render/bundle`, `scene/preview`, `scene/capability`):**
  - `bundle.FrameStats.Unsupported` and `bundle.UnsupportedDiagnostics` name each part of a frame that the Go renderer skips, and each texture or environment map that it replaces with a placeholder. A post effect without a native pass, such as `taa`, `ssr` or `decals`, now gives `scene.native.post_effect_unsupported`. It used to vanish without a message.
  - `scene/preview` and `gosx scene` name every authored field that changes no pixel, for scenes, objects, materials, lights, water, environments, post effects and page settings. Splats, ribbons and deformable bodies count as dropped records, so a poster of a scene with one now fails its fidelity gate. `scene.preview.environment_fields_ignored` is now a warning.
  - `docs/scene3d-renderers.md` has a Native column and a list of native gaps, from `capability.Native` and `capability.NativeGaps`. Tests render every row.
- **Realtime across servers (`hub`, `hub/redis`, `room`, `room/redis`):**
  - Broadcasts, latched messages, shared state, presence and shared documents reach clients on every server that uses the same backplane. Players find, join and resume a room from any server. See `docs/hub-backplane.md` and `docs/rooms.md`.
- **Editor (`lsp`, `editor/vscode`):**
  - Find references, rename and workspace symbols work across `.go` and `.gsx` files, including unsaved ones. Long searches show progress and can be cancelled. Rename refuses, with the reason, when it cannot prove the result.
- **Pages compiled to Go (`cmd/gosx`, `route`):**
  - With `build.pages.compile` set to `true`, `gosx build` turns file-routed pages and layouts into Go functions that write the same HTML, byte for byte. The build lists what stays interpreted, and why.
- **Islands and engines in streamed sections (`server`, `island`, `hydrate`):**
  - `ctx.DeferState` and `ctx.SuspenseState` stream a section whose islands, engines, hubs and controllers start in the browser. The resolver gets its own `*server.PageState`; register them on `state.Runtime()`. `DeferStateWithOptions` and `SuspenseStateWithOptions` take the same options as `DeferWithOptions`.
  - In a `ctx.Defer` or `ctx.Suspense` resolver, an island registered on the runtime of the page still shows its HTML but does not start, because the page manifest was sent before. The server now logs this once for a page.
  - New for custom renderers: `hydrate.Manifest.SetIDScope`, and `EnableLateSections`, `Fork` and `ForkScriptsWithNonce` on `island.Renderer`.
- **Pull request checks (`.github`, `scripts`):**
  - CI now refuses a pull request with an unexplained break of the exported API, a dependency without a reason, a new known vulnerability, new dead code, a commit that does not build, or a fix without a test that failed before.
  - There is a pull request template, and forms for bug and rendering reports. `CONTRIBUTING.md` has the setup and first steps, and `SECURITY.md` says how to report a vulnerability in private.
- **WebXR (`scene`, `client/runtime/scene3d`):**
  - `scene.XR` adds a button that starts a VR or AR session, with controller and hand select events. Both renderers draw one view per eye. It is tested with simulated devices only, not yet with a headset. See `docs/scene3d-xr.md`.
- **Scenes in a web worker (`scene`, `client/runtime/scene3d`):**
  - `Props.OffscreenWorker` draws a scene in a worker. Scenes with splats, text atlases, water, deformables, HTML textures or DOM-region effects stay on the main thread.
- **External frame loops (`client/runtime/scene3d`):**
  - `handle.setFrameDriver` lets a host drive the frames of a mounted scene. See `docs/engine-frame-loop.md`.
- **`scene.Zero` (`scene`):**
  - Many number fields read 0 as "not set" and use their default. `scene.Zero` asks for a real 0, for example `scene.Vignette{Intensity: scene.Zero}`.
- **Splats and sound (`scene`):**
  - `scene.SplatSHNone` draws a splat without spherical harmonics. `scene.AudioCue.NoLoop` plays a looping clip once.
- **Elio VFX and Elio Synth (`scene`):**
  - `scene.ElioVFXConfig` has the new fields `Position`, `Radius`, `Rate`, `Color`, `Gravity`, `Floor` and `Cloth`. Elio VFX needs WebGPU; a page on WebGL2 logs that it is missing.
  - `scene.SynthTexture(recipe)` uses an Elio Synth recipe as a material texture on WebGPU and WebGL2.
- **Material animation that repeats (`motion`, `scene`):**
  - `motion.Track.Loop` repeats one track. `scene.MaterialUniformAnim.Loop` and `Duration`, which had no effect, use it, and material animation now works on built-in materials: color, glow, roughness, metalness and opacity.

- **Lens glare (`scene`):**
  - `OpticsConfig.Glare` puts light around surfaces brighter than paper white, on WebGPU and WebGL2. `GlareStrength`, `ChromaticGlare` and `AnamorphicGlare` set how strong, how coloured and how wide it is.
- **Bright highlights and wide colours on WebGPU (`scene`):**
  - With `Props.WebGPUToneMapping` set to `"extended"`, highlights pass above standard white on a high-dynamic-range screen. `OpticsConfig.EDRHeadroom` sets how far.
  - `Props.WebGPUColorSpace: "display-p3"` works for frames with a tone-mapping pass. Authored colours look the same.
  - `scene.OpticsAgX` and `scene.OpticsPBRNeutral` name the curves of `OpticsConfig.ToneMapping`.
- **More to turn down on slow devices (`scene`):**
  - `QualityRung.AuxiliaryScale`, `MSAASampleCap` and `SelectiveSpecular` set the reflection size, the antialiasing samples and specular-only bloom for one step of a quality ladder on WebGL2.
- **Hair strands (`scene`):**
  - `HairSSSConfig.Strands` and `HairMaterial` draw hair on WebGPU and WebGL2.

### Changed

- **Faster pull request CI (`.github/workflows/ci.yml`, `internal/citest`, `Makefile`):**
  - Heavy suites (`go-desktop-fuzz`, `desktop-macos`, `go-race-tests`, `go-cli-tests` shards, `wasm-tests`, `wire-gates`, Scene3D v1 browser proofs, and `browser-tests` shards) now skip on pull requests and run on every push to `main` and manual dispatch, keeping release gating (`scripts/check-release-ci.sh`) intact.
  - Non-CLI unit tests (`make test-unit`) support 3-way sharding via `UNIT_SHARD=0|1|2`, and `go-tests` uses a shallow `fetch-depth: 2` checkout with `BASE_SHA=HEAD^1`.
  - Node test groups support deterministic sharding via `NODE_TEST_SHARD=<index>/<total>`, used in a 2-way matrix for `js-tests-scene3d` and `js-tests-scene3d-b`.
  - `make test-perf-browser` runs only packages containing `//go:build browser` tests (`./perf`, `./perf/perftest`, and the browser tests in `./perf/ouroboros`) instead of re-running non-browser tests in `./perf/budget` and `./perf/ouroboros`.
- **Page rendering (`route`, `markup`):**
  - Unknown methods and unsupported expressions fail in development with the file and line. In production they are logged once where the value is only shown, and fail the page where it decides something. A server without `GOSX_ENV` counts as development.
  - `route.RenderProgramComponent` runs `actionPath`, `asset`, `flashValue`, `len` and `stylesheet` without a binding. Before, they rendered nothing there.
  - A page with 100 items takes 33 allocations in production instead of 352.
- **TypeScript only (`examples`, `editor`, `cmd/gosx`, `internal/repohygiene`):**
  - Hand-written browser scripts are TypeScript now, and a test rejects new hand-written `.js` files.
- **Scene3D frames (`client/runtime/scene3d`):**
  - Scenes repeat less work between frames. After a slow frame with software rendering, drawing pauses so that input and game steps keep running.
- **Smaller pages (`server`, `island`, `client/runtime/host`):**
  - The navigation runtime loads with the first in-page navigation, and pages with only ahead-of-time compiled islands load a small island runtime. The starter home page falls from 28,727 to 6,047 bytes. Pages with an application script, an analytics snippet or an inline event handler load the full runtime as before, unless the script carries `data-gosx-standalone`: your word that it calls no GoSX API.
- **3D settings that did nothing (`scene`, `client/js/bootstrap-src`):**
  - The browser dropped eleven scene settings without a message: `Foliage`, `WaterWakes`, `GPUDriven`, `SWRaster`, `RadianceCascades`, `Optics`, `StudioIBL`, `PlanarReflector`, `SelenaEffect`, `SelenaPostChain` and `FrameGraph`. They now take effect, on WebGPU only; a page that falls back to WebGL2 draws the scene without them. A scene that already sets one of them can look different.
  - `GPUDriven.Batches` now sets level of detail, occlusion and moving transforms per batch. An invalid batch is logged and left out. A device that cannot draw this way keeps the ordinary path.
  - The visibility buffer (`VisBuffer`, `SWRaster`) smooths edges like ordinary drawing, and small triangles leave no holes. With four samples it takes about 64 more bytes of GPU memory per pixel, about 130 MB at 1920x1080.
- **3D motion settings that did nothing (`scene`, `client/runtime/scene3d`):**
  - A node, light or environment that leaves the scene plays its `Transition.Out` and `OutState`. Entry transitions play for nodes that a command adds, and models have transitions too.
  - Rotation and scale clips, `Spin`, `FloatBehavior` and `OrbitAround` move their targets: meshes, groups, models, points, instanced meshes, labels, sprites and lights. Tweens and timelines move and fade all of these too.
  - `LODGroup` works with every kind of node. The children of a mesh move and turn with it.
  - Live commands clear fog, ambient light and instanced-mesh settings that a new state leaves out, and patch static models.
  - Scenes that use this load one more file, `bootstrap-feature-scene3d-motion.js`.
- **3D light settings that did nothing (`scene`, `client/runtime/scene3d`):**
  - `Environment.AreaLights` lights WebGL2 scenes too. `CastShadow`, `Radius`, `Tangent`, `Color` and two-sided lights work on both renderers, and metals, terrain and crowds receive these lights.
  - `Range` and `Decay` work on point, spot and rect-area lights. Ranges above 256 are kept.
  - A rect-area light no longer counts twice when a scene also uses `HairSSS` or area lights.
  - Scene validation and the browser console report unknown area-light shapes and more than 32 area lights.
- **3D shadow settings that did nothing (`scene`, `client/runtime/scene3d`):**
  - A `PointLight` with `CastShadow` casts shadows on WebGPU and WebGL2. Terrain casts too, unless you set `Terrain.CastShadow` to false. Scenes that already set these look different.
  - Materials that move their vertices cast the shadow of the moved shape: Selena surfaces and shaders on both renderers, `CustomMaterial.VertexGLSL` on WebGL2. Cut-out materials cast shadows with holes, also when they are instanced, skinned or morphed.
  - `Shadows.Atlas`, `AtlasSize` and `AtlasMaxPixels` work on WebGL2, so more than two directional or spot lights can cast. Without `AtlasMaxPixels`, the tiles may fill the whole atlas.
  - `Environment.VSM` changes ordinary drawing on WebGPU and uses all its fields. A `ShadowSoftness` of 0 is a hard edge. Without `StaticPageCache` the visible pages are drawn again every frame.
  - `Environment.VolumetricFog` draws on WebGL2 too, and `VolumetricLight.CastShadow` cuts shafts into the lit air.
  - Scenes that use these load one more file, `bootstrap-feature-scene3d-shadows.js`. A sun or a spot light over plain meshes does not need it.
- **Custom and Selena material settings that did nothing (`scene`, `client/runtime/scene3d`):**
  - `CustomMaterial.VertexWGSL`, `FragmentWGSL` and `Uniforms` work on WebGPU meshes. The GLSL hooks on WebGL2 now combine with detail layers and lobe maps. See `docs/scene3d-selena.md`.
  - `CustomMaterial` and Selena materials keep `IOR`, the specular settings and `Detail`. A surface material also uses the `Clearcoat`, `Sheen`, `Transmission` and `Emissive` values that its own code leaves at zero, and its lobe maps on WebGL2.
  - `SelenaSurfaceV3Options.Hooks` adds your shader code at eleven named places, and `OverrideValues` work with an `@id` on WebGL2.
  - A surface that transmits shows the scene behind it. Surface materials take part in `GTAO`, `SSR` and `WBOIT` on WebGPU.
  - A `SelenaTexture` works on every kind of Selena material, and `TextureDescriptor.Channels` picks the channel of roughness, metalness and occlusion maps.
- **Post effect settings that did nothing (`scene`, `client/runtime/scene3d`):**
  - `GTAO`, `SSR` and `WBOIT` draw on WebGL2 too, and `SSAO` there is the same horizon-based occlusion as on WebGPU. Its `Slices`, `Steps`, `Falloff`, `IndirectStrength` and `BilateralBlur` work on both.
  - `GTAO` no longer darkens open flat surfaces. `SSR` on WebGPU reflects in the right direction, without stripes and at the `Intensity` you set, so it is easier to see than before.
  - `GodRays` without a physical sky come from the first directional light. `TAA` stays on in WebGL2 scenes that draw lines.
  - `TAA` finishes its picture in a still scene: the scene draws 40 more frames after each change and averages the last 32. A slow device stops earlier, four seconds after the change at the latest. Before, it stopped after one frame and could keep the FXAA picture.
  - Adaptive quality counts every costly effect, so a slow device can drop more of them than before.
  - The flagship preset draws lens glare instead of `Bloom` when its optics are on.
  - WebGL2 scenes that use these effects load one more file, `bootstrap-feature-scene3d-screen-fx.js`.
- **Picture output and quality settings that did nothing (`scene`, `client/runtime/scene3d`):**
  - WebGL2 scenes with a post effect, tone mapping or exposure keep smooth edges, and `Props.MSAASamples` works there. The multisampled buffers take more GPU memory; `MSAASamples: 1` turns them off.
  - `Props.CanvasAlpha` works on WebGPU. A live change of `Environment.Exposure` or `Environment.ToneMapping` changes the picture.
  - Every `AutoQualityGovernor` field, the adaptive cooldowns and `AdaptiveTargetFrameMS` from 1 to 1000 reach the browser, also in a running scene. A field you leave out keeps the browser's default.
  - A quality rung can ask for no points and no compute graphs with `scene.Zero`. `ExpensivePassCadence` works for shadows on WebGL2.
  - `Environment.TAAU` runs one upscaler per frame instead of two, and `ReactiveMask` covers blended meshes. An orthographic scene draws at full size without it. WebGL2 reports the feature as missing.
  - `WithFlagshipEDR` asks for the extended range of a high-dynamic-range screen. It has not been seen on such a screen yet.
- **Zero, large and unset 3D values (`scene`, `client/js/bootstrap-src`, `client/runtime/scene3d`):**
  - A camera with a zero coordinate mounts where you put it; a `Z` of 0 became 6 before. An empty `scene.OrthographicCamera` selects the orthographic camera, and a presentation view applies its whole camera.
  - Hidden caps are gone: the intensity of a light stopped at 6, ambient, sky and ground light at 4, and environment images at 8. Scenes that go above them get brighter. The `LightRig` presets keep their look: their fill and neon lights now have the 6 that was drawn.
  - A shadow bias that you leave out is 0.005 for a sun and 0.00002 for a spot light. `ContactShadow` is visible and soft without settings, and particles without an end size or opacity keep their start values. A live change of the start value leaves an end value that you set alone.
  - `FlatMaterial` shows its own color on WebGL2 too, whatever the light.
  - A `DayCycle` scales the light, fog and sky values that you wrote instead of replacing them, and works without a physical sky.
  - `Environment.IBL.SphericalHarmonics` lights diffuse surfaces when the scene has no environment image.
  - Post effects that you pass by pointer, such as `&scene.Bloom{}`, are drawn.
- **Shader warm-up that missed shaders (`scene`, `client/runtime/scene3d`):**
  - `Props.ShaderWarmup` also compiles the programs for detail and lobe maps, shadows, instanced meshes, particles and every listed post effect. Before, the first draw that needed one of them still had to wait for it.
  - `Props.PipelineWarmup` compiles its entries with the first frame: GLSL on WebGL2, WGSL on WebGPU. It did nothing before. An entry that does not compile is reported in the console with its label.
  - `Environment.PipelineIDBCache` stores what the renderer compiled for a page and compiles it in the background on the next visit. `DBName` and `MaxEntries` apply. Each page has its own set.
  - `Decals` draws every pool in `Pools`, not only the first eight, and tints decals with every color format that the rest of the scene accepts.
- **Path tracing and global illumination that ignored the scene (`scene`, `client/runtime/scene3d`):**
  - Both now use the lights, colors, falloff, sky, environment map, probe light, materials, instances and poses that the rasterizer draws with. Before, a traced picture showed other lights and often white meshes.
  - A still scene keeps drawing until the picture has converged: up to `MaxFrames` samples for the path tracer (a negative value never stops), 96 frames for global illumination.
  - `scene.GIModeHybrid`, `scene.GIModeDDGI` and `scene.GIModeRadianceCascades` name the modes. The probe grid is centered on the world origin.
  - Bounced light no longer shows the probe grid as blocks on walls. A probe kept 15% of its weight at the edge of its cell and then dropped out.
  - `GPUBVHConfig.MaxTriangles` leaves out what does not fit and says so in the console. The path tracer and global illumination share one tree.
  - On WebGL2, `backendCaps` lists `path-tracing`, `global-illumination` and `gpu-bvh` as degraded.
- **Fewer draw calls (`client/js/bootstrap-src`, `client/runtime/scene3d`):**
  - Meshes that share geometry and material draw as one batch, and each keeps its own events, picking and commands. A test scene with 10,000 boxes in 8 looks makes 8 batches, and moving one box uploads 64 bytes.
  - A moving camera no longer scans every instance of a large batch on the CPU.
- **3D start-up (`island`, `client/runtime/scene3d`):**
  - A page with a 3D scene preloads the renderer it will use, so `EnableScene3DBackendPreload` has no effect any more.
  - Camera controls, pointer input, WebGPU post effects, crowds, live model updates, the stats overlay, the worker host, the GPU-driven host and the XR session are files of their own now. The core 3D file is 14 KB smaller (Brotli).
  - The open ocean of each renderer is a file of its own too, `bootstrap-feature-scene3d-webgl-ocean.js` and `bootstrap-feature-scene3d-webgpu-ocean.js`. A scene without an ocean downloads 5 KB less (Brotli). A scene that gains an ocean later shows it as soon as the file has arrived.
  - A page lists only the files that its scene uses. A feature that starts later finds its file through `scene3d-chunks.<hash>.json`. Pages that GoSX renders need no change. If you write the script tags yourself, also serve that index and the new `bootstrap-feature-scene3d-*.js` files.
  - `bootstrap.js` no longer holds everything: it loads `bootstrap-feature-scene3d-shadows.js`, `bootstrap-feature-scene3d-screen-fx.js`, `bootstrap-feature-scene3d-gpu-driven-host.js` and `bootstrap-feature-scene3d-instanced-shaders.js` when a scene needs them. Serve all four under `/gosx/`.
- **Back faces (`client/runtime/scene3d`):**
  - Every mesh now hides its back faces on both renderers, unless its material sets `DoubleSided`. Before, WebGL2 drew both sides of every mesh, and WebGPU both sides of see-through ones. Set `DoubleSided` on glass or foliage that should show its far side.
- **Deformable splats (`client/runtime/scene3d`):**
  - `YoungsModulus`, `PoissonRatio` and `Density` now all change how a body moves, so a deformable splat moves differently than before. Changing them on a live scene starts the body again from rest.
- **Elio VFX defaults (`scene`):**
  - Ribbons, cloth, depth collision and the floor at y = 0 ran even when a scene did not ask for them. They are off now unless you set them.

### Fixed

- **Instances and shapes (`scene`):**
  - An instance with a negative scale draws with the right side out. Before, its faces were turned inside out.
  - `Colors` of a batch takes any CSS colour, such as `red` or `hsl(120 100% 40%)`.
  - A cylinder with a radius of 0 at one end is a cone, a plane takes its height from `Height`, and a torus knot uses the segment counts that you set.
- **Post effects that darkened the scene (`scene`, `client/js/bootstrap-src`, `client/runtime/scene3d`):**
  - A `PostFX` chain without a `Tonemap`, for example only `Bloom` or `FXAA`, showed linear light, so lit objects turned dark. The scene now stays as bright as without effects: after an effect that works on light, such as `Bloom`, comes the tone curve and exposure of the environment, and effects such as `FXAA` work on the finished colors. Scenes made only of points, particles, lines, ribbons or splats are unchanged. If you brightened a scene to make up for this, take that out. Chains with a `CustomPost` are unchanged.
- **Bloom that broke into a grid (`scene`, `client/runtime/scene3d`, `render`):**
  - On WebGL2 and in the native renderer, a `Bloom.Radius` above 5 left gaps in the glow. On WebGPU, the glow stopped growing above a radius of 11. All renderers now draw the same smooth glow, which grows with the radius. With the default radius, the glow is a bit over a third as wide as before on WebGL2, wider in the native renderer, and unchanged on WebGPU.
- **Ambient light missing until the second frame (`client/runtime/scene3d`):**
  - On WebGL2, an environment image and `IBL` data took effect one frame late, and the first frame of a scene with either had no ambient light. A still scene draws no second frame, so it could stay that way.
- **Fog that darkened the scene (`client/js/bootstrap-src`, `client/runtime/scene3d`):**
  `Environment.VolumetricFog` or `Environment.Haze` in a scene without `PostFX` showed the picture without its tone curve and sRGB conversion, so everything looked too dark: in a test scene with fog too thin to see, a wall went from 165 to 64 of 255. GoSX now ends such a scene with the environment's tone curve. A scene that was brightened to make up for this may need less light.

- **Dark halves in WebGPU crowds (`client/runtime/scene3d`):**
  - A crowd of a model with a double-sided material lights the back of its faces, as WebGL does. Before, those parts drew too dark on WebGPU.
- **Crowds without their colours (`client/runtime/scene3d`):**
  - An animated `InstancedGLBMesh` always draws as one batch per body part and shows the `Color` of each instance. Before, each figure was drawn on its own, without its colour, on pages that load `bootstrap.js`, and on any page where the model file was ready before the renderer.
- **Damaged compressed data (`scene`):**
  - `scene.DecompressFloat64Array` checks how much data a chunk holds before it reserves memory. Before, two bytes that claimed 134 million values reserved 1 GB on a server and ended a WebAssembly program.
- **The native renderer draws every moved mesh and line (`render/bundle`):**
  - Some moves were not drawn until something else in the mesh changed, because the check for changes missed them. They were moves between round positions or through the origin, for example an instanced mesh from (0, 0, 0) to (2, 2, 0) or from (5, 3, 0) to (-5, -3, 0), and two instances that traded sides. Objects and lines that turned half round at the origin, and lines with a new color, could keep the old picture too. A static shadow could stay behind in the same way, also after a plain move of an object.
  - To see every move, the renderer now keeps a copy of the instance transforms it uploaded, 128 bytes per instance.
- **Blank expressions on server pages (`route`, `internal/exprmethod`):**
  - String, collection and conversion methods, such as `{data.name.ToUpper()}`, rendered nothing outside islands.
- **Excluded folders in public files (`cmd/gosx`):**
  - Islands and page CSS from folders in `build.bundle.exclude` were still written to `dist/assets`, which is public. If you use the setting to hide pages, rebuild and deploy.
- **Lost edits in shared documents (`client/bridge`):**
  - Browsers that loaded the same saved document used one author ID, so edits could overwrite each other. Each load now gets its own.
- **Engines lost from streamed pages (`server`):**
  - When two deferred sections, or a section and the page body, registered engines, islands or scripts at the same moment, some were lost and never started in the browser. In versions built from `main` since the last release, this could also stop the server process. `PageRuntime` and `DeferredRegistry` can be used from several goroutines now.
- **WebAssembly start (`client/runtime`):**
  - When the browser rejects streaming compilation, the runtime falls back to compiling the downloaded bytes.
- **Baked image lighting (`scene`):**
  - Lighting baked with `assetpipe/ibl` was ignored in the browser when a scene copied its texture formats, `rgba16float` and `rg16float`. Scenes now accept these names as well as `rgba16f` and `rg16f`.
- **Navigation from a small page to an island page (`client/runtime/host`):**
  - The full runtime now replaces the small one, and sound settings, forms and actions carry over.
- **Shadows of instanced meshes (`client/runtime/scene3d`):**
  - On WebGPU, instanced meshes cast the same shadows as single meshes and as WebGL2 now, so existing scenes can look slightly different. A double-sided flat sheet that faces the light no longer casts a shadow when it is instanced.
- **Neural splats (`client/runtime/scene3d`):**
  - The browser looked for the neural-splat file under a misspelled name, so it never used the address in the page.
- **Shadowed instance batches (`client/runtime/scene3d`):**
  - On WebGPU, a batch of 4,096 or more instances that casts shadows skipped its culling step and could draw old data.
- **Splat settings that did nothing (`scene`, `client/runtime/scene3d`):**
  - `Opacity`, `Tint`, `PointScale`, `SHDegree`, `ClipMin` and `ClipMax` now change the picture, and WebGL2 draws spherical harmonics as WebGPU does.
  - A splat follows its `ParentNode`, shows its `FallbackPosterURL` until it has loaded, and reacts to create, patch, transform and remove commands.
- **Faster sorting of large splat clouds on WebGPU (`client/runtime/scene3d`):**
  - A cloud of more than 4,096 splats is sorted again whenever the camera moves. Most of that time went into adding up counts in a single GPU workgroup. The work is now spread over the GPU, and the splats are drawn in exactly the same order.
  - Such a cloud no longer needs a separate shader on a device with the optional `subgroups` feature. That shader did not compile, so sorting failed where a scene asked for the feature.
- **Less CPU work per frame for animated characters (`client/runtime/scene3d`):**
  - Posing a model's skeleton made new matrices for every joint in every frame, and the browser then had to clean them up. The matrices are now kept and used again, with the same results.
- **Splats that drew twice (`client/runtime/scene3d`):**
  - On WebGPU, a splat outside the view could make the last splat of a cloud of up to 4,096 draw twice, too large and too bright.
- **Sound settings that did nothing (`scene`, `client/js/bootstrap-src`):**
  - Envelopes of synth layers, tone delays and the `Depth` of a cue are heard now. The rate of a synth layer ranges from 0.05 to 4.
  - `Preload` and `ContentType` of a clip are used, and a scene that mounts again keeps the volume and mute that the player set.
- **Effect settings that did nothing (`scene`, `client/runtime/scene3d`):**
  - Elio VFX: depth collision, distance-field collision, ribbons, cloth and culling can each be switched on alone.
  - Particles: `Once`, `Bounds`, `Scatter`, an odd number of spiral arms, the default turbulence frequency and specular render fragments work. Soft particles fade only by depth.
  - On WebGL2, particles and points that have faded out no longer draw. Without a blend mode, a burst that had ended left a dot at its emitter.
  - Decals: angle fade and hard edges are right on WebGPU. A pool, decal or material name that is left out is logged.
  - Terrain: changes of its look apply to a live scene. Ribbons without an ID get one, and scatter species that are too dense are logged.
- **Post effect defaults (`scene`):**
  - A post effect field that you leave out uses its documented default. Before, many reached the browser as 0: `TonemapGT` without a `Contrast` drew an almost grey picture. Use `scene.Zero` for a real 0.
- **Specular bloom beside particles (`client/runtime/scene3d`):**
  - On WebGPU, `Bloom` with `BloomSourceSpecular` stopped working when a scene had particles with their own shaders.
- **Large worlds (`scene`, `client/runtime/scene3d`):**
  - `Environment.WorldStream` streams the world that `ManifestURI` names: full models near the camera, simple stand-ins farther away and flat pictures beyond them. Turning it off on a live scene removes the models.
  - `Environment.FloatingOrigin` and `WorldStream.FloatingOrigin` draw relative to an origin that follows the camera, so a scene thousands of kilometres wide keeps its precision. Positions that the scene reports stay in world coordinates.
  - `Compression.LOD` works without `Progressive`. `LODLevel.Distance` is measured to where the object stands in the world, also for imported models and scaled or turning groups.
- **WebGPU ribbons (`client/runtime/scene3d`):**
  - A ribbon whose shader was still compiling made the whole scene fall back to WebGL. The scene now draws without it until the shader is ready.
- **Glass on WebGPU (`client/runtime/scene3d`):**
  - A `StandardMaterial` with `Transmission` showed only the light around it, so clear glass in front of a red wall was white. It now shows the scene behind it, as on WebGL2.

## v0.69.2

This version was never published. Its changes ship with v0.70.0.

- **Ribbons, crowds and splats in a still scene (`client/runtime/scene3d`):**
  - A ribbon, crowd or splat whose file arrives after the last frame is drawn now. Before, it stayed invisible in a scene that does not move, is paused or respects reduced motion.
  - The same goes for terrain, wave spectra, compute graphs and compute particles that a command adds, on the page and in an offscreen worker.
  - A still scene with splats stops drawing once they are loaded. Before, it drew every frame for as long as the page was open.

### Changed

- **Releases need passing CI (`scripts`, `.github/workflows`):**
  - `scripts/release.fw` and the release workflow refuse a new tag on a commit whose `ci.yml` run did not pass, or when the newest `determinism-arm64` run on the default branch failed.
- **Runtime build cache (`internal/runtimebundle`):**
  - Entries under the user cache folder that no build has used for 48 hours are removed. Before, the cache only grew.

### Fixed

- **WebGL features missing from the shipped bundles (`client/runtime/scene3d`, `internal/runtimebundle`):**
  - The bundle build shortens shader text. Several features patch a shader by searching for the original text, found nothing, and were left out without an error. These draw again: crowd colours and shade variation, a second texture coordinate set for occlusion and emissive maps, more than eight lights on plain meshes, and 2D culling in very large scenes.
  - The bundle tests now check every shader patch against the shortened text.
- **WebGL terrain (`client/runtime/scene3d`):**
  - Terrain did not draw. Its shader used 18 textures where WebGL2 guarantees 16, and it never wrote a vertex position.
- **White sheen on WebGL materials (`client/runtime/scene3d`):**
  - Skinned, detail-mapped and Selena materials, and other programs that read the material uniform block, drew a full white sheen when the material set none. They now match plain materials.
- **WebGPU features that switched the whole scene to WebGL2 (`client/runtime/scene3d`):**
  - Global illumination, the path tracer, area lights and subsurface scattering wrote to the texture they were reading. The particle simulation and the subsurface pass also used bindings that did not match their shaders. Scenes with these features now stay on WebGPU.
- **Area lights from Go (`client/runtime/scene3d`):**
  - The client ignored the position, direction, normal, tangent and shape that Go sends, and one-sided lights shone out of their backs.
- **Second texture coordinates on WebGPU (`client/runtime/scene3d`):**
  - Static models use them for occlusion and emissive maps. Before, they used the first set.
- **Image encoder slots (`imagepipe`):**
  - An image takes only as many encoder slots as it can use at once, so single-format work leaves room for other images.

## v0.69.1

### Added

- **Live Lazy-Chunk Wiring for Wave 45 Subsystems (`internal/scenechunks`, `internal/sceneprobe`, `internal/runtimebundle`, `scene`, `island`, `client/runtime/scene3d`):**
  - Wired `gpu-driven` (subgroup culling + `SharedArrayBuffer` transform ring, `DemandOrder: 29`), `foliage` (`DemandOrder: 30`), and `water-wakes` (`DemandOrder: 31`) as content-gated lazy chunks with ES-module bridges/entries, `scene.Environment`/`SceneIR` opt-in configs (`GPUDrivenConfig`, `FoliageConfig`, `WaterWakesConfig`), probe detection, and live WebGPU pre/post/dispose hooks while keeping `wire-gate` 11/11 within budget (no budget raises).

### Fixed

- **Classic-Script `.mts` Export Stripping (`internal/runtimebundle`):**
  - Added line-preserving `stripClassicMTSExports` for concatenated `.mts` lazy chunks (`sw-raster`, `visbuffer-tile`, `radiance-cascades`, `optics`, `planar-reflector`, `studio-ibl`) so none leak raw ES `export` syntax (`Uncaught SyntaxError: Unexpected token 'export'`) in browsers. Covered by `TestClassicMTSChunksHaveNoRawExports`.
- **Determinism Lint, Nested Modules & WASM Zero-Alloc (`motion/animgraph`, `scene`, `examples/native-webgpu`, `client/wasm`):**
  - Resolved all 58 `make lint-deterministic` violations across `motion/animgraph/motionmatch.go`, `scene/behaviors.go`, `scene/builder.go`, `scene/cyclorama.go`, `scene/foliage.go`, `scene/material_presets.go`, and `scene/water_wake.go`.
  - Updated `examples/native-webgpu/go.{mod,sum}` to match root `m31labs.dev/selena` pin.
  - Fixed `TestSharedSignalBatchArgsUseStackAndStayReentrant` allocation regression in `client/wasm` using per-invocation string scratch.
- **Synchronous Scene3D Disposal & JS Suite Repairs (`client/runtime/scene3d`, `client/js`):**
  - Made `disposeMountedScene()` in `mount.ts` execute cleanup synchronously while still returning the worker-disposal promise, fixing `scene3d-followup-lifecycle`, `scene3d-render-before-models`, and Chromium CUBICSPLINE disposal mismatches.
  - Restored moved WebGL BRDF shader comment lines so `SCENE_PBR_FRAGMENT_SOURCE` hash matches `swarm-wave-c-webgl2-turbo.test.mts`, fixed bundle exclusion reasons, ocean removal status, crowd/DOF/detail/atmosphere/basis/frontier test suites, and refreshed `docs/packages.md` and `perf-loader` fixtures.
- **Honest Vulkan Recorder Documentation (`render/gpu/vulkan`):**
  - Clarified package, `ProbeLoader()`, `Open()`, and `Device` docs to state plainly that `render/gpu/vulkan` is currently a pure-Go deterministic command recorder (`RecordingDriver`) and `Open()` returns `LoaderError` wrapping `gpu.ErrUnsupported` until loader entry points are bound.

## v0.69.0

### Added

- **Unified Default Flagship HDR Pipeline (`scene`, `client/runtime/scene3d`, `dev/studio_ui`, `scripts`):**
  - Added 1-line Go entry points (`scene.NewFlagshipShowroom`, `WithFlagshipPipeline`, `FlagshipPipelineConfig`, `FlagshipAgXLook`) backed by an aliased HDR frame graph (`flagship-pipeline.mts`, `flagship-pipeline-bridge.ts`) bundled via `sceneModuleEntry` (`selena-effect-entry.ts`) with `.mts` loader support and auto-detection on `frameGraph`.
  - Added the `Flagship Showroom` Studio preset with AgX Look, EDR headroom, and glare controls (`dev/studio_ui/selena_params.mts`), plus the live Chromium WebGPU proof script (`scripts/scene3d-flagship-pipeline-proof.mts`) verified at 11/11 passes.
- **Scene3D Presentation, Beauty Chunks & View Transitions (`scene`, `client/runtime/scene3d`, `client/runtime/host`):**
  - Added magic stage/material/behavior presets, Studio IBL, planar reflector, Selena curl-particle & cinematic post-chain runner, cyclorama backdrop, and View Transitions support.
- **GPU-Driven Subgroup Execution & Lock-Free Transform Ring (`client/runtime/scene3d`, `scene`):**
  - Added `subgroups`-accelerated frustum/Hi-Z/Multi-LOD indirect culling, radix sort, and clustered light tiling (`gpu-driven-subgroups.mts`), a lock-free triple-buffered `SharedArrayBuffer` 64-byte transform ring with `ArrayBuffer` fallback (`sab-transform-ring.mts`), and a zero-alloc Go 100k instance packer (`scene/gpu_driven_lod.go`).
- **Native Desktop Parity (`render/gpu/vulkan`, `render/gpu/scenehost`, `render/gpu/metal`):**
  - Added pure-Go zero-cgo Vulkan backend (`render/gpu/vulkan`), unified native `render/gpu/scenehost` runtime for running Go+Selena scenes on any `render/gpu.Device`, and Darwin Metal Selena slot mapping (`SelenaMetalSlotMap`, `MapSelenaBindingsToMetal`) with parity tests.
- **Living Procedural Worlds & Studio GPU Profiling (`client/runtime/scene3d`, `scene`, `dev`, `dev/studio_ui`):**
  - Added 1M-blade GPU wind + trample foliage (`foliage-wgpu.mts`, `scene/foliage.go`), dynamic rigid-body shallow-water wakes + refractive caustics (`water-wakes-wgpu.mts`, `scene/water_wake.go`), Scene Studio GPU pass waterfall/flamegraph (`dev/studio_ui/profiler.mts`), and sub-16ms live Selena shader hot-swap (`POST /api/studio/selena/hotswap`).
- **Selena Frontier #5 Pin & Naga Certification (`go.mod`, `internal/runtimebundle`):**
  - Upgraded `m31labs.dev/selena` to `v0.10.1-0.20261221173005-13b0713d329d` (IR register-pressure/algebraic/CSE optimizer, Material Layers v2 DSL, zero-alloc `selena bindgen`) and extended `TestScene3DFrontierWGSLNagaCertification` to cover Wave 45 WGSL shaders (`foliage-wgpu.mts`, `water-wakes-wgpu.mts`, `gpu-driven-subgroups.mts`).

### Changed

- **Repo-Wide Slimming & Default-Path Performance (Waves 42–44):**
  - Shipped single-pass sim/game serialization, WASM JSON diet, WebGPU cloud/bundle/loop optimizations, GTAO/SSR/DOF/Optics quality improvements, BRDF shader compression, and SSR/physics/room/budget/assetpipe/audio performance gains across Go web, hub, WASM, and Scene3D while keeping all 11 `wire-gate` routes within budget.

### Fixed

- **Bridge Dispatch, WGSL Certification & TypeScript Ratchets:**
  - Unified single-context (`wgpuLazyCtx`) bridge dispatch across Studio IBL, planar reflector, Selena effect/post-chain, and Optics AgX tonemap while preserving legacy positional compatibility.
  - Fixed WGSL uniform array stride (`vec4u`) and mixed signed/unsigned arithmetic caught by Naga in `gpu-driven-subgroups.mts`, plus Wave 40–44 Naga-certified shader fixes.
  - Fixed strict TypeScript typing and renderer-architecture reference registry ratchets across Wave 40–45 suites.

## v0.68.0

### Added

- **Scene3D WebGPU Frontier (`client/runtime/scene3d`):**
  - Added client lazy-chunk detection for the four Wave 37 frontier chunks (`sw-raster`, `visbuffer-tile`, `radiance-cascades`, `optics`), live `OffscreenCanvas` worker `ready`/frame/resize/input/error-fallback/ack-dispose transport, `sourceView`-keyed optics bind-group caching, and lazy controller cleanup on disposal.
  - Wired hybrid software compute raster routing for sub-4px microtriangle clusters sharing Hi-Z occlusion, plus parallel workgroup shared-memory VisBuffer tile deduplication/compaction with a bounded per-tile unique-material budget.
  - Added 2-slot async ring-buffered VSM GPU feedback readback and compaction feeding the page allocator and LRU eviction, mip-aware page-table indexing, parent-mip fallback sampling, and clipmap overlap blending.
  - Added live Neural Radiance Cache reservoir-exchange and cascade-input WGSL compute pipelines with epoch validation, direct Radiance Cascades to GI/NRC handoff, idempotent Radiance Cascades disposal, and a 2D volumetric cloud shadow transmittance compute pass with 1x1 white fallback.
  - Upgraded Gaussian splats with a GPU atomic visible-splat counter and 2-slot async staging readback ring, and denser SH coefficient packing (~25% lower VRAM).
  - Added lazy Basis PNG fallback decoding, direct GPU-compressed texture block uploads, worker Draco/Basis task routing with Transferables and inline fallback, and TAAU object-motion validity with history cut/topology invalidation.
- **Lit2D Live WebGPU & Studio/Host Ergonomics (`client/runtime/lit2d`, `client/runtime/host`, `dev/studio_ui`):**
  - Wired live WebGPU sprite and lighting frame submission into Lit2D mount/driver with positional light radius attenuation (`plain`/`point`/`spark`/`glow`) and an alpha-composited `uiTexture` overlay pass.
  - Restored `contenteditable` DOM Range anchor/focus selection across host patches.
  - Wired live `gosx:scene3d:frame-graph` GPU timings and clarified WebGL2 fallback labeling in GoSX Studio.
- **Selena Warmup, Native Metal, Compiler/LSP/CSS, Server/Auth/Resumability, Game/Physics/Audio/Net & Asset Pipeline (`scene/selenabuild`, `render/gpu/metal`, `strictcheck`, `lsp`, `css`, `highlight`, `auth`, `ratelimit`, `server`, `island`, `sim`, `physics`, `motion`, `room`, `game/audio`, `assetpipe`, `cmd/gosx`):**
  - Added source-bearing WGSL/MSL Selena warmup manifests (`WarmupEntry`, `BuildWarmupManifest`, updated `ManifestToWarmupJSON`).
  - Implemented synchronized Darwin Metal `ReadAsync` buffer readback (`commandBuffer` `commit` + `waitUntilCompleted`).
  - Added transitive local dependency fingerprinting in `strictcheck`, dependency-safe LSP oracle invalidation with cancellable version-coalesced async `didSave`, `@supports`/`@container` grouping preservation plus `@scene3d` diagnostics in `css`, and a zero-problem single-parse fast path in `highlight`.
  - Replaced single-slot OAuth pending state with a multi-entry digest-keyed state set, sharded FNV-1a keyed rate limiter locks with incremental expiry, added global deferred SSR worker semaphore (`MaxGlobalDeferredWorkers`) and writer-direct non-cacheable streaming, and wired `hydrate.ResumablePolicy` (`data-gosx-hydrate`/`-media`) into island rendering.
  - Added bounded replay history cap options in `sim`, zero-alloc scratch buffers in dynamic CCD (`physics`), bounded close-safe `RoomLink` datagrams (`MaxDatagramBytes`), and live `EvaluatePortalPath`/`SpatialVoiceParams` helpers in `game/audio`.
  - Added SHA-256 verification and auto-repair for corrupt same-size `assetpipe` cache blobs, symlink rejection at the static export ZIP writer boundary, and content-addressed incremental `imagepipe` variant caching.

### Fixed

- **WGSL Certification & Correctness Fixes (`client/runtime/scene3d`, `sim`, `motion`, `room`, `dev/studio_ui`):**
  - Fixed two WGSL bugs caught by Naga certification: replaced an illegal storage-pointer function parameter in the VSM fallback helper with module-scope page-table access, and renamed reserved keywords in the Neural Radiance Cache compute shader.
  - Fixed packed-f16 Gaussian splat culling WGSL 8-word stride decoding (`unpack2x16float`) and included full camera orientation, roll, focal length, and viewport in the sort-cache key.
  - Fixed 32-bit negative-slice panics in `sim` binary snapshot bounds validation using `uint64` prefix/suffix checks, clamped the motion-matching catch-up loop, restored `closed` channel and context cancellation under `outMu` in `room/transport`, and fixed the unreachable `!key==='f'` fit shortcut in Studio.

## v0.67.0

### Added

- **Live Content-Gated WebGPU Frontier Chunks (`internal/scenechunks`, `scene`, `client/runtime/scene3d`):**
  - Added four opt-in, content-gated lazy chunks with classic window-API bridges wired into deferred WebGPU pre-frame and post-frame dispatch hooks (zero eager bytes added on default routes):
    - `bootstrap-feature-scene3d-sw-raster.js` — hybrid software compute rasterizer invoked before hardware VisBuffer rasterization.
    - `bootstrap-feature-scene3d-visbuffer-tile.js` — VisBuffer tile classification and indirect material shading pass.
    - `bootstrap-feature-scene3d-radiance-cascades.js` — Radiance Cascades global illumination feeding GI and path-tracer passes.
    - `bootstrap-feature-scene3d-optics.js` — AgX and Khronos PBR Neutral tone mapping with display-gamut selection and glare hooks.
  - Added typed Go scene properties, registry entries, live-wire tests covering classic bridge publication, controller/encoder fallback paths, hook ordering, and disabled-feature inertness.
- **Selena Wave 34 Bindings (`scene/selenabuild`):**
  - Added Go wrappers for Selena Wave 34 shader compilation and pipeline tooling (`VisBufferTileWGSL`, `VisBufferTileMetal`, `EmitComputeOpWGSL`, `EmitComputeOpMetal`, `BuildPipelineManifest`, `DiffPipelineManifests`, and `ManifestToWarmupJSON`) with Naga validation tests.
- **Zero-CGO Darwin Native Metal Backend (`render/gpu/metal`):**
  - Implemented dynamic `dlopen`/`dlsym`/`objc_msgSend` Metal framework bindings for Darwin `arm64` and `amd64` with zero `CGO_LDFLAGS`, safe headless VM handling, and cross-compile verification.
- **Permanent Naga WGSL Certification & Live Browser Frontier Proof (`internal/runtimebundle`, `scripts`):**
  - Added a permanent Naga WGSL certification test gate (`TestScene3DFrontierWGSLNagaCertification`) validating frontier WGSL shaders against Naga (explicitly skipping only the two `enable subgroups;` kernels pending upstream Naga subgroup support).
  - Added a standalone Chromium WebGPU frontier proof script (`scripts/scene3d-frontier-browser-proof.mts`) verifying live shader compilation, pipeline creation, and AgX tone-map readback over a local secure HTTP context.

### Fixed

- **Wave 36 CI Stabilization & Wave 37 Shader Fixes:**
  - Fixed five WGSL bugs caught by Naga certification across dual-Kawase bloom shaders (`peakCap` scope, missing contribution term, escaped newline joins) and the 2DGS surfel shader (dropped shadow visibility binding).
  - Fixed WebGPU temporal upscaling Catmull-Rom/Lanczos-2 sampling, post-depth buffer sizing for 64-byte DOF parameters, multi-scatter BRDF shader hashing, path-tracer convergence, VSM dirty-page tracking, world-stream optional load context and baseline scoring, and pipeline IDB cache `schemaVersion` 3 expectations.
  - Fixed inverse kinematics rotation frame conversion ($M^{-1}$ vs $M^{-T}$), shortest-arc Euler angle wrapping during pose interpolation, strict TypeScript coverage across Scene3D test suites, `netplay/webrtc` module tidying, WASM flagship build entrypoint, wire budgets for the three deferred Scene3D routes (`+0` eager bytes on all 11 routes), and ML GPU verification script type-stripping and splat focal scaling.

## v0.66.0

### Added

- **Selena Integration & Typed Capabilities (`go.mod`, `scene/selenabuild`, `client/runtime/scene3d`):**
  - Bumped `m31labs.dev/selena` through `v0.10.1-0.20261221023211-92bc2cf30711` (Waves 20–34: static shader cost ledger, structured artifact reload diffing, loop/branch uniformity & matrix identities, incremental parse session, volumetric-clouds, layer-stack & `optics` AgX/Khronos PBR Neutral/dual-Kawase material packs, typed `Half`/`SampleArray`/`SubgroupOp` IR ops & WGSL/Metal/GLSL/GLES emitters, compute/task/mesh stages, VisBuffer tile-classify IR/WGSL/Metal emitters, subgroup/atomic/compute IR passes, LRU `CompileCache`, IR liveness/register-pressure analysis, and pipeline manifest & reload diffing).
  - Added `scene/selenabuild` typed capability inspection and negotiation (`InspectModuleCapabilities`, `EmitWithCapabilityNegotiation`, and all 7 frontier packs in `FrontierPacks()`: `hdr`, `volumetrics`, `splats`, `hair`, `layers`, `clouds`, and `optics`).
  - Added WebGPU device feature gating and fallback telemetry for Selena shaders declaring `enable f16;`, `enable subgroups;`, or `binding_array` (`webgpu-selena-surface.ts`).
- **Scene3D Frontier & Lit2D Rendering (Waves 20–35):**
  - HDR/EDR display, GPU-driven culling & indirect dispatch, GPU-resident DAG cut selection, resident bindless/array VisBuffer material texture table, shared GI/NRC/PathTracer radiance transport, lazy GI/PathTracer HDR output handoff, material-prep churn fix, WebGL2 clustered PBR draw loop, SSR/GTAO/cloud-shadows/NRC-hair upgrades, Gaussian splat frustum culling, and world-stream directional priority.
  - Added hybrid SW compute rasterizer (`sw-raster-wgpu.mts`), VisBuffer tile classification (`visbuffer-tile-classify.mts`), persistent VSM page cache & DAG (`vsm-wgpu.ts`), Radiance Cascades + ReSTIR + NRC handoff (`radiance-cascades-wgpu.mts`), unified volumetrics & sky (`volumetrics-wgpu.ts`, `webgpu-atmosphere.ts`), 2DGS surfels + subgroup radix sort (`splat-wgpu.ts`, `splat-wgsl.ts`, `splat-sort-wgsl.ts`, `splat-relight-wgsl.ts`), unified world/splat HLOD streaming (`world-stream.ts`, `splat-stream.ts`), whole-frame RenderGraph aliasing (`rendergraph-wgpu.ts`, `webgpu-frame-graph.mts`), multi-scatter GGX + Marschner hair & dual-lobe SSS (`webgpu-brdf.ts`, `hair-sss-wgpu.ts`), reactive TAAU + opt-in lazy TAAU dispatch (`taau-wgpu.ts`, `webgpu-lazy-feature-dispatch.ts`), and AgX HDR + dual-Kawase bloom + thin-lens DOF (`optics-tonemap-wgpu.mts`, `webgpu-bloom.ts`, `dof-wgpu.ts`).
  - Added pipeline-manifest prewarm key/record helpers (`pipeline-idb-cache.ts`, `webgpu-passes.ts`, `webgpu.ts`) and mocked-WebGPU end-to-end frontier pipeline proof (`client/js/scene3d-frontier-pipeline-e2e.test.mts`).
  - Added `OffscreenCanvas` worker render runner (`offscreen-worker-runner.mts`) with opt-in `webgpu-worker`/`webgl2-worker` routing and safe main-thread fallback in `mount.ts`.
  - Upgraded `client/runtime/lit2d` with live textured/lit WebGPU sprite and lighting framegraph, safe 1x1 white atlas fallback, and measured-frame-time `LitQualityController` (`quality-controller.mts`).
- **Release Automation (`scripts/release.fw`):**
  - Replaced legacy corpus-gated release wrapper with governed Ferrous Wheel release automation (`ferrous-wheel run scripts/release.fw`) invoking `release check`, `make release-gate`, and `.github/workflows/release-governed.yml`.
- **Native Metal, Text, Audio, Resumability, Parity & WASM Tooling (Waves 20–33):**
  - Added native Metal contracts, cross-platform capability/format/command-stream bridge (`render/gpu/metal/native_bridge.go`), zero-cgo Darwin `NativeHost` scaffold (`render/gpu/metal/native_darwin.go`, returning `ErrUnavailable` until Metal framework device probing is wired), and `desktop.RegisterDefaultMetalHost`.
  - Added zero-dep OpenType shaping (`textlayout/opentype.go`), SDF/MSDF glyph contour rasterizer (`textlayout/msdf.go`), and opt-in Selena MSDF text shader (`render/boardgpu/board_text_msdf.sel`).
  - Added per-island resumability triggers & versioned state snapshots (`hydrate/resumable.go`), typed `query.QueryCache` (`query/cache.go`), and optimistic mutation runner (`action/optimistic.go`).
  - Added allocation-free partitioned overlap-add HRIR convolver (`game/audio/worklet/hrir.go`) and deterministic acoustic rooms/portals graph (`game/audio/portal.go`).
  - Added deterministic keyframe + XOR/RLE chunk delta replay codec (`det/parity/delta_codec.go`) and WASM binary section/closure attribution analyzer (`cmd/gosx/wasm_size_report.go`, `client/wasm/diet_test.go`).
- **Core Engine, Networking, Tooling & Performance (Waves 20–32):**
  - Mutation-driven static physics broadphase, island-local solver scheduling, DBVH/CCD upgrades, async dirty-region navmesh rebuilds (`game/navmesh/async`), quantized motion-matching DB & planted-foot locking (`motion/animgraph/foot_lock.go`).
  - Streaming zero-copy CRDT hashing, WebTransport `RoomLink` datagrams & quantized AOI deltas, LSP snapshot cache, ESM AOT reachability pruning, parallel `assetpipe` DAG/meshlet/audiobake execution, `io.Writer` SSR streaming with bounded deferred concurrency, pre-bound `route` expression cache, and Dev Studio live Selena bridge & GPU flamegraph/timeline upgrades.
  - Added route pre-bound expression concurrency tests/benchmarks (`route/expr_bind_bench_test.go`) and SSR streaming writer/concurrency/escaping tests (`server/stream_writer_test.go`).

### Fixed

- Fixed dropped WebGPU lazy GI/PathTracer HDR output handoff and revision-keyed material-prep churn (`Wave 30`).
- Fixed lazy `buildIslands()` / `buildIslandWork()` initialization in `physics/world.go` (`Wave 31`).
- Kept deterministic `game/navmesh` clean by isolating async obstacle rebuilds under `game/navmesh/async` (`Wave 31`).
- Removed the `scene` import boundary violation from `render/boardgpu/board_text_msdf.go`, fixed the `room/transport` link coalescing startup flake, fixed WebGL2 `scene/capability` lights evidence test, and updated `dev` frontier pack assertions for all 7 packs (`Waves 34–35`).

## v0.65.0

### Added

- [Scene3D material relief](docs/scene3d-image-quality.md) on WebGPU and WebGL2.
  `StandardMaterial` accepts packed `ORMMap` textures, `HeightMap` and
  `ParallaxScale`. Models with no lights or lighting environment now get
  preview lighting. For a deliberately dark scene, set
  `Environment.AmbientColor` to `"#000000"` with zero ambient intensity.
- [Optional Draco and Basis decoders](docs/scene3d-codecs.md) for the browser
  glTF loader. Serve the codec files with your application.
- [GoSX Studio](docs/scene3d-studio.md) for editing scenes and materials.

- **Scene3D Gaussian Splatting & Soft-Body NeDO Cages (`scene`, `hub/scene3d`, `server`, `client/runtime/scene3d`):**
  - Declarative `scene.Props.Splats` (`scene.SplatIR`, `scene.SplatDeformConfig`, `scene.IRSplatNode`, `scene.LowerSplat`) with content-gated lazy loading (`bootstrap-feature-scene3d-splat.js` via `data-gosx-scene3d-splat-url`) so scenes without splats pay zero script bytes or GPU overhead.
  - Native browser rendering on **WebGPU** (compute bitonic depth sort, SH0–SH3 instanced splatting, MSAA sample count and selective-bloom MRT alignment, shared `depth24plus` testing, and behind-camera culling) and **WebGL2** fallback.
  - Real-time Neo-Hookean **NeDO tetrahedral cage** soft-body deformation (`ElasticTetCageSolver`, `deformGaussiansByTetCageCPU`, `window.__gosx_scene3d_splat_api` `poke`, `handleCanvasClick`, `bounceFloor`, `setYoungsModulus`, `reset`, `setSource`, `getStatus`).
  - Live CRDT replication and tick-ordered interaction messages (`(*scene3d.Doc).ApplySplatDiff`, `ExtractSplatSnapshots`, `SplatImpulseEvent`, `SplatCageKeyframe`, `SplatEventQueue`).
  - Server-side `.ply` serving with SHA-256 ETag caching, async generation jobs, and EOS Microcosm SSR poster rendering (`server.NewMicrocosmSplatHandler`, `server.FetchMicrocosmPoster`, `server.RenderMicrocosmPosterFromPLY`).
  - Live `/demos/splat-lab` interactive demo and documentation (`docs/scene3d-splats.md`, `/docs/guides/splats`).
- **Scene3D Wave 4–6 Rendering, Instancing, Motion & Deformable Upgrades (`scene`, `render`, `motion`, `assetpipe`):**
  - Upgraded WebGPU/WebGL2 PostFX, GI/SSR, TAAU, PBR specular/transmission, GPU-driven instancing & indirect draw (`S3D-48`), accelerated motion matching (`S3D-46`), cooked KTX2 HDR IBL (`S3D-28`), and Eos NeDO v4-only deformable optimizer support (`#1050`–`#1054`).
  - Content-gated `webgpu-water`, `webgpu-crowd`, `control-forms`, and `dom-regions` chunks (`#1044`) and zero-churn WebGPU bind-group/material caching (`#1043`).

### Fixed

- Preserved GLSL `out`/`inout` parameter qualifiers during WebGL2 shader local minification (`internal/runtimebundle/glsl.go`) so `gosxDirectBRDF` and every non-water WebGL2 scene compile cleanly.
- **Waves 10–19 & PRs `#1065`–`#1074`:**
  - **Scene3D WebGPU & WebGL2:** Basis KTX2 BC7/ASTC 4×4/ETC2 block and mip-chain transcoding and GPU uploads with single RGBA PNG fallback; staged WebGPU mip streaming extended to device-enabled BC7, ASTC 4×4, and ETC2 RGBA formats; compact 64-byte WebGPU GPU culling output (saving 16 MB per million instances) with slot-5 instance-color binding; static Scene3D mesh reuse across camera pans and zooms; animated GLB crowd shader advertisement (`NeedsWebGPUCrowd`, gated on WebGPU availability); revisioned immutable instance streams; WebGL2 source-offset `bufferSubData` & VAO reuse; owned per-material prepared-uniform snapshots fixing scratch aliasing and covering all extra PBR fields; detached busy crowd readback retirement; Basis fallback object-URL revocation on disposal; TAA lens-shift reset; WebGL FBO restore after MSAA resolve; splat renderer disposal on ownership loss; opt-in full-spectrum deterministic ocean surface evaluation in `vessel.Sea`.
  - **Browser Runtime, Server, Auth & Sync:** Browser memory budgets (JS heap, WASM linear memory, estimated GPU allocations, combined peak) enforced across all 16 page types; stale form/bridge callback guards; atomic Redis ISR body/freshness publish under refresh lease; lifecycle-bounded ISR render timeout; AOI replication kept supplemental to authoritative room snapshots so `game/netsync` keeps `haveAuth`, with coalesced supplemental delivery and hot-join remote keyframe baseline; deterministic quick-match tie-break; bounded `netplay` relay history (`NewRelayWithHistory`) and streaming `ReplayArchive`; bounded CRDT compaction tombstones; magic-link `Referrer-Policy: no-referrer` and bounded rate limiting; bounded GitHub OAuth profile decode; Lit2D recovery cleanup; bounded navigation beacon dedupe; already-aborted `createDOMScope` cleanup; WebMCP duplicate dedupe and `MaxResultBytes`.
  - **Compiler, Tooling, Assets & Physics:** Short-circuit parity for file routes and compiled islands; `os.OpenRoot` symlink containment in `assetpipe/build.go` and `cmd/gosx/desktop.go`; multi-collapse LOD attribute provenance composition; `NaN`/Inf rejection and canonical LOD cache keys; `imagepipe` pre-decode dimension/pixel cap and unified outer/inner worker budget; nil-tree release guards, schema-safe byte-bounded transpile cache, `format.SourceWithOptions` and tree release, CSS `!important` cascade, LSP real UTF-16 formatting range; opt-in dynamic CCD V3 physics snapshots (default `false` keeps V2), zero-alloc `sweepDynamicPairsScratch`, empty-world snapshot clock restore; `Field.SampleInto`; deterministic `det` root-motion yaw; perf retry `InitialAttempt` preservation, `FailOnInconclusive`, and WebGL2 3D texture memory accounting.

## v0.64.0

### Added

- Selena `v0.10.0` (`adapter/gosx/v0.10.0`) shader/material runtime upgrade:
  deformable and physical-sky support, PBR specular/transmission parity, and
  validated WebGPU/WGSL shaders.

- Large meshes can stay out of the page. Set `scene.Props.GeometryAssets` to a
  `scene.NewGeometryAssets` store and mount it (`app.Mount("/gosx/geometry/",
  store)`): every immutable object or instanced mesh whose vertex data is at
  least 8 KiB (`scene.GeometryAssetMinBytes`) is written as a `verticesURL` to
  a content-addressed file the store serves, and the browser fetches the files
  before the scene mounts. `InstancedMeshIR` gains `VerticesURL`, the mount
  resolves it as it already did for objects, and `gosx export` stages each
  referenced file under `/gosx/geometry/`. See `docs/game-performance.md`.
- First-person input without `syscall/js` in the game. `Map.MouseDelta` and
  `Map.WheelDelta` (`game/actions`) return the pointer and wheel movement the
  most recent `Update` took in, in the units the events carried; an axis action
  bound to mouse motion stays limited to [-1, 1]. `browser.Element` gains
  `RequestPointerLock`, which swallows a refused request (no panic, no unhandled
  promise rejection), and `FocusWith(browser.FocusOptions{PreventScroll: true})`.
  `browser.Document` gains `PointerLockElement` and `ExitPointerLock`.
  `actions.RequestPointerLock` now takes the same safe path.
- Animated glTF crowds can cast shadows. Set `scene.InstancedGLBMesh.CastShadow`
  (off by default) and each instance in the batch draws into the shadow passes
  on WebGPU and WebGL, at the cost of one extra instanced skinned draw per batch
  primitive per pass. A casting crowd also redraws cached shadow-atlas tiles
  every frame, so its shadows follow the animation.
- WebGPU rendering: unified single-encoder Hi-Z and late-cull frame
  submission ordering (`wgpuPrepareOcclusionMainPass` /
  `wgpuExecuteOcclusionMainPassSplit`, eliminating mid-frame `queue.submit`
  stalls), $O(1)$ GPU-scene cluster dispatch packing with hard
  instance/meshlet bounds validation, typed `scene.Shadows.Atlas` /
  `AtlasSize` / `AtlasMaxPixels` plus `scene.PointLight` shadow fields and
  six-face point-light atlas allocation under hard pixel caps, and PBR MRT
  diffuse-albedo output for the `gi-wgpu` composite with `albedoSource`
  diagnostics (`gbuffer`, `fallback`, `missing-disabled`).
- Subresource Integrity (`integrity="sha256-..."`) attributes on script
  preloads (`island` `scriptPreloadAttrs`) and Scene3D backend preload links
  when complete SHA-256 digests are available (#776).

### Fixed

- A repository-wide review (GPT-6.2 Astra, 29 slices covering every source
  file) found about 700 defects. The fixes, each with a regression test, cover
  the compiler and Go lowering, the island VM and generated ESM, routing, ISR
  and caching, auth and sessions, the CLI and static export, the client
  runtime, Scene3D's WebGL and WebGPU renderers, the native renderer, physics,
  networking, game systems, the asset pipeline, tooling and the examples. The
  findings and fixes are listed in the pull request.
- `navmesh.FindPath` no longer routes a path corner to the wrong end of a
  shared edge when a wide polygon borders a long thin one. The funnel ordered
  each portal's left and right ends by the line between the two polygon
  centers, which can run past the edge; it now looks from inside the first
  polygon toward the edge midpoint.

- `navmesh.FindPath` no longer returns a `Partial` path just because the start
  point snapped to a polygon cut off from the rest of the mesh (a body standing
  a little off the mesh edge, next to the walled-in floor inside a solid box).
  For starts just outside the mesh, it tries the nearest
  polygons within one agent diameter (up to eight).

- `assetpipe/navbake` no longer bakes polygons over obstacles or splits a floor
  into disconnected pieces. When a walkable region had two or more holes, the
  bridge that joins a hole to the outer contour could cross a hole not yet
  joined, could end at the wrong copy of a repeated vertex, and the ear clipper
  rejected valid ears next to a repeated vertex, so it filled holes with
  triangles and left rooms joined by a wide doorway unconnected (`FindPath`
  returned a `Partial` path). Bridges are now checked against every hole and
  against the angle at both ends, and repeated vertices no longer veto an ear.
- Hub sync retry handoff and pending-offer tracking, $O(touched)$ CRDT
  rollback backups, lock-safe audio `beginPlay()` allowing closes while
  pending, and externalized `GeometryAssets` handling in
  `scene.compileScene` are fixed.
- `netplay.NewSession` and `NewNPlayerSession` no longer reject a custom
  `StallTimeout < RTTWait` when using a fixed `InputDelay` (#842).

### Changed (action needed)

- `physics/hubrunner` now checks who sent each network input. A hub client
  could name another player's body in its input payload and push it, because
  the adapter dropped the sender before applying impulse, force or torque
  commands. The runner now asks an authorizer about each command and drops it
  by default. Pass a per-body ownership policy in `Options.InputAuthorizer`
  (or through `NewRunnerWithOptions`), or set `AllowUnrestrictedInputs: true`
  only when control is truly shared. Until you do one of these, existing
  `New` and `NewRunner` callers lose their network inputs.
- Redis revalidation keys now share one cluster hash tag,
  `{<prefix>:revalidation}`. On Redis Cluster every `RevalidatePath` and
  `RevalidateTag` used to fail because the keys lived in different slots, so
  cached pages stayed stale. The keys have new names: upgrade every instance
  that shares a Redis namespace together, issue outstanding invalidations again
  after the upgrade, and delete the old `…:revalidation:…` keys when
  convenient.
- Shader manifests now hash every entry and prewarm field, and the schema
  version is 2. Before, an edited stage constant or prewarm flag still passed
  `Verify`. Rebuild manifests with `BuildShaderManifest` or
  `BuildShaderManifestFromDir`; `ParseShaderManifest` and `Verify` reject
  version 1 manifests.
- `RagdollBodyState` carries `Force` and `Torque`, and the ragdoll binary format
  is version 2. A force applied just before a snapshot used to be lost on
  replay. Version 1 snapshots still load, with zero pending force and torque.
- `host.GamepadReader` has an idempotent `Release()`. A polled reader used to
  keep two window listeners and its callback forever. Call `reader.Release()`
  when the code that owns the reader tears down.
- The preview relay stays off until the host page sets
  `window.__gosx_preview_trusted_relays` to the trusted `{prefix,
  allowedOrigin}` pairs before the runtime starts. A preview URL used to be
  able to authorize its own relay origin.
- Managed form actions to another origin are rejected, and adding a CSRF token
  keeps a `Request`'s existing headers. Programmatic actions used to send the
  document's CSRF token to any origin. Point managed actions at a same-origin
  endpoint.
- `scene.FitPerspectivePoints` now returns `Rotate(-o.Pitch, 0, 0)`, matching
  Scene3D's `-Z` forward (it previously returned positive `o.Pitch`).
  Consumers that negated `Camera.Rotation.X` locally must remove that sign
  flip.
- `scene/preview` (`viewRotation`) and `scene/geom` box/plane UVs now match
  browser orientation; regenerate committed `scene/preview` golden images.

### Changed

- Zero-error strict TypeScript across the browser runtime modules: Scene3D
  (`scene3d-noimplicitany`), Host (`host-strict`), and Embedded
  (`embedded-strict`), with tightened `tests-strict` ratchet compliance.
- Core `scene` optimizations (`eachShaderLibPair` zero-alloc traversal,
  `provenNumericSliceEqual` integer/index slices, and empty-map diff fast
  paths), `markup` optimizations (`RenderHTML` `<link>`-gated icon lookup,
  `strconv` integer attributes, and lowercase fast-path `isVoidElement`), and
  Scene3D planner/material optimizations.
- Mesh vertex streams (positions, normals, UVs, tangents) are written into
  the page at float32 precision, the precision the browser uploads them at:
  each value is the shortest decimal that reads back to the same float32.
  Nothing drawn changes. A scene with large procedural meshes serialises
  about a third smaller (one game's page went from 16.06 to 10.50 MiB, back
  under the 16 MiB limit `gosx export` analyses). Go code keeps
  the float64 values; a value outside float32's range keeps float64
  precision.

## v0.63.0

### Fixed

- GSXR binary frames now reach the page over a hub. The browser runtime used to
  drop every binary WebSocket frame on a hub connection, and `gsxr.ts` never told
  the Go runtime about a signal, so `hub.BroadcastBinary` of a
  `bridge.EncodeGSXRFrame` frame did nothing. The runtime now recognizes a frame
  that starts with `GSXR`, passes it to the new `__gosx_apply_gsxr_frame` wasm
  export (which calls `Bridge.ApplyGSXRFrame`, so islands re-render), and applies
  the GPU sinks; when the Go runtime is absent or rejects the frame, the
  JavaScript codec delivers it to DOM subscribers. Other binary frames are still
  ignored. Proof: `go test ./client/bridge -run TestGSXRHub`,
  `TestRuntimeApplyGSXRFrameExport` under js/wasm, and
  `node --test client/js/runtime-gsxr-hub-binary.test.ts`.
- `engine.Ring` (the GSXR v1 shared ring, also under `scene.CommandRing`) read and
  wrote Head, Tail and Dropped with plain loads and stores, so a producer and a
  consumer on different goroutines raced (`go test -race` reported a data race).
  The header words now use `sync/atomic`, with a release store of Head after a
  slot is written and an acquire load before it is read. `InitRing` and
  `OpenRing` now reject a backing slice that is not 4-byte aligned, as their error
  text already said. On js/wasm Go compiles `sync/atomic` to plain operations, so
  ordering against a JavaScript worker still depends on the worker using `Atomics`.

### Added

- Static shadow layer. `scene.Mesh.StaticShadow` and `scene.Model.StaticShadow`
  (opt-in, with `CastShadow`) move a mesh's shadow into one extra depth layer per
  directional light, fitted to the marked meshes and drawn only when the light
  direction or a marked mesh changes. Large fixed geometry beyond the cascades'
  reach, such as a stadium bowl, now shades the play area. WebGPU, WebGL2 and
  the native renderer agree. The layer costs one more `ShadowSize` map per light
  (counted in `ShadowMaxPixels` in the browser; a fixed 2048 map, about 16 MB,
  natively). Spot lights, skinned, crowd and instanced meshes ignore the flag;
  custom Selena materials that sample the cascades by hand do not read it. The
  shadow uniform buffer grows from 656 to 816 bytes on WebGPU and the native
  scene uniform from 400 to 480 bytes, which breaks a custom shader that
  hard-codes either layout.
- `scene.Sky` gains `HorizonTint`, `HorizonTintStrength` and `ZenithDarken` for
  the physical sky (issue #989). The tint mixes a colour into the radiance by a
  horizon weight, `pow(1 - max(dir.y, 0), 3)`, times a sun-facing term, so a low
  sun can give a golden-hour horizon on its side while `ZenithDarken` keeps the
  top of the frame deep blue. `Sky.PhysicalRadiance`, the GLSL and WGSL
  `gosxPhysicalSky` (which takes a new `tint` argument), the ocean reflection
  and the atmosphere haze and clouds share the formulas. With all three fields
  at zero the output is bit-identical to before (a hash test pins it).
  Consumers: none break; a renderer that calls `gosxPhysicalSky` itself must pass
  the new sixth argument (`vec3(0.)` for no tint).
- `platform/opengame` is the host adapter for OpenGame (opengame.io). A Go
  WebAssembly game calls `Init`, `Ready`, `OnPause`, `OnHostMute`,
  `OnPlayerChange`, `RequestFullscreen` and `Track`; the page opts in with
  `RequireFeature(opengame.Feature)`. Two build-only runtime chunks carry it:
  `opengame` (the bridge, a few hundred bytes of gzip) and `opengame-sdk` (the
  vendored `@opengamehq/sdk` 0.5.1, Apache-2.0), which loads only inside an
  OpenGame frame. Outside OpenGame every call does nothing and nothing waits.
- `actions.BrowserConfig.PreventWheel` makes the wheel listener active and lets
  a game cancel the wheel turns it uses, so the page around it does not scroll.
- Scene3D ribbons: `scene.Ribbon` draws a camera-facing strip that tapers in
  width (`HeadWidth` to `TailWidth`, in world units or screen pixels) and fades
  in alpha (`HeadAlpha` to `TailAlpha`), for a trail behind a moving object.
  `CommandSetRibbonPoints` (kind 18) replaces the points each frame, as
  little-endian float32 triples in base64, with no new object. The renderer
  rewrites one existing buffer per ribbon (`bufferSubData` in WebGL,
  `queue.writeBuffer` in WebGPU) and reallocates only when capacity grows.
  `RibbonTrail` is an allocation-free ring buffer that builds the command, and
  `DiffScene` turns a points-only change into it. The renderer lives in the lazy
  `bootstrap-feature-scene3d-ribbon.js` chunk, advertised only for scenes that
  declare a ribbon. Guide: `docs/scene3d-ribbons.md`. Closes #992 (option 1).
- Scene3D overlays: `scene.Mesh`, `scene.InstancedMesh` and `scene.Ribbon` take `Overlay`
  (`scene.OverlayAlways`, `scene.OverlayBias`) and `OverlayOrder`, so a ground marker
  stays visible through characters standing on it. An overlay draws after the opaque, alpha
  and additive passes and before post-processing, never writes depth, and keeps its
  material's blending. `OverlayAlways` turns the depth test off; `OverlayBias` keeps it and
  pulls the object toward the camera by a fixed depth bias. Both WebGL2 and WebGPU honour
  it; WebGPU uses its own pipeline variant per mode. See `docs/scene3d-overlay.md`. Proof:
  `go test ./scene -run Overlay`, `node --test client/js/scene3d-overlay.test.ts`.

- `physics.RagdollDirector`: a generic ragdoll director on top of
  `ActiveRagdoll`. It owns a world with a flat ground and any number of actors.
  An actor tracks a clip pose, goes physical on `Hit`, and hands back to the clip
  on `BeginRecovery`, following a motor-strength schedule (`RagdollTone`) and a
  blend-weight schedule (`RagdollBlend`). It tethers each root to an anchor,
  blends clip and physical rotations (`BlendedRotations`), measures pose error
  and ground contact error (`PoseError`, `MeasureContact`), and saves and
  restores its whole state bit-exactly (`Capture`, `Restore`, `Record`,
  `RestoreKey`). Guide: `docs/physics-ragdoll.md`.
- `client/browser/press`: a press on an on-screen control acts when the app
  redraws the control between pointer down and up. A browser sends `click` only
  when a press ends on the element it began on, so a rewritten panel dropped the
  press. `press.Bind` names controls by attributes you choose (for example
  `data-control`), acts on the replacement element at release, acts on the click
  when the element survived (one action per press), drops the duplicate click,
  and tracks each pointer on its own. `press.Tracker` holds the logic and runs
  in `go test` with fake controls. Proof: `go test ./client/browser/press` and
  `go test -tags e2e -run TestPressByKey ./e2e/` on Chromium 1248.
- `game/boot` gains `SceneReadiness`, the check for a Scene3D scene's first
  playable frame. It completes when the mount has drawn N complete frames, no
  shader is still compiling and an app predicate holds, and it ends as
  `SceneComplete`, `SceneDegraded` (frame cap or time limit reached, but a
  complete frame exists) or `SceneTimedOut`, with a reason. `Report` carries
  shader and frame counters, a progress value and `Data()` page attributes;
  `DOMSceneObserver` writes them to the root dataset (js/wasm). It reads a
  `boot.SceneSurface` (`*scene.Surface` satisfies it), so tests use a fake.
- Consumer corpus release evidence. `scripts/corpus/run.sh -T vX.Y.Z` is a
  release mode in which every consumer needs a result for every check: a failed
  fetch or an exhausted time budget (SKIP) fails, a failure whose baseline also
  failed is no longer ignored, and only an unexpired `known.tsv` waiver excuses
  a failure. Every run writes `receipt.json` (GoSX and consumer commits,
  per-check status and baseline, waivers applied with their `known.tsv` row,
  runner version). `known.tsv` rows have an `expires` release column. The
  `Release` workflow takes a `corpus_receipt` input and a new `corpus-evidence`
  job that publish needs: the receipt must pass `scripts/corpus/receipt` for the
  release commit and match the digest in a `ci/corpus-release` commit status.
  Everyday runs (without `-T`) keep their exit rules.
- CI now derives two lists from the source tree instead of keeping them by
  hand (`scripts/ciscope`, `internal/ciscope`). `make lint-deterministic` and
  the arm64 goldens lint and test every package marked `//gosx:deterministic`;
  before, seven marked packages (`rng`, `render/lit2d`, `game/feel`,
  `game/internal/clockfeel`, `game/actions/internal/pressbuffer`,
  `game/navmesh`, `examples/game-stress/stress`) were never linted. The new
  `go-nested-modules` job (`make test-nested-modules`) vets and tests every
  nested Go module (`editor`, `hub/webtransport`, `netplay/webrtc`,
  `game/teamai/arbiterrules`); only `editor` was tested before. Tests fail when
  a marked package is outside the arm64 workflow's path filter or when the
  gates stop using the derived lists.
- `physics/verlet` simulates 2D ropes, cloth grids, a pendulum, a seeded wind
  field and one-way capes and tails with position-based dynamics. Every step
  takes `dt` from the caller, solids are an optional `SolidAt(x, y)` interface,
  and steps are deterministic and do not allocate.
- `render/lit2d/ref`: a CPU reference renderer for the lit 2D G-buffer and the
  unlit path. It implements `lit2d.Sink`, rasterises the sky, layers (with
  scroll classes) and sprites into `gAlbedo`, `gAux` and `gMat` by written
  integer rules, and snaps albedo to the palette into `final`. The browser
  passes must match its bytes. Goldens are PNG files under `testdata/`;
  regenerate with `GOSX_UPDATE_LIT2D_FIXTURES=1`.
- `physics/tile2d`, GoSX's first 2D simulation: a tile grid with a real tile
  size (solid, one-way, ladder and 45 degree slope tiles, and game-defined
  kinds), integer actors that move with sub-unit remainders, ride and are
  pushed by moving solids, overlap zones with enter, stay and exit, a ride
  along a path, a spatial hash for hitbox against hurtbox queries, and a
  `SolidAt(x, y float64)` point query that a particle system can use. Steps
  take the caller's step length.
- `physics/particles2d` is a fixed-size, seeded CPU particle pool for 2D:
  emit with a cone and speed and life ranges, gravity, drag, wander, optional
  die, bounce or stick collision through `Solid.SolidAt(x, y)`, contact
  reports, and closed-form `Loop` particles for seamless loops. A full pool
  drops new particles. `Step` and `Emit` do not allocate.
- `engine.LitSurface`: an opt-in `lit2d` runtime chunk with WebGPU-first,
  WebGL2 fallback rendering, Selena screen materials, named render targets,
  asynchronous capture and integer-scale image presentation.
- `rng` provides SplitMix64 streams, ordered integer hashes, value, fractal and
  cellular noise, and periodic loop helpers. AI, speech and terrain share the
  mixer without changing their output; synth retains its distinct legacy hash.
- `motion.DampedSpring`, `DampedSpring2`, `AngleSpring` and `SpringBank` provide
  closed-form, stateful springs with frequency, damping ratio and impulses.
- `camera.Rig2D` in `game/camera` is a 2D follow camera with a dead zone,
  look-ahead, offset, vista and lock zones, an arena lock, a bounds clamp,
  optional whole-pixel output and a separate pixel-space shake. It takes dt
  from the caller and reuses `SmoothDamp` and `Shake`.
- `actions.Buffer` remembers unconsumed presses on the fixed-step tick clock,
  with duration and tick windows, cancellation and explicit consumption.
- Game clocks support opt-in hitstop, timed slow motion and display jitter
  snapping. `game/feel` maps named events to feedback, applying the largest
  camera and timing effects once per tick.
  Runtime snapshots carrying active effects are written as version 3; with no
  effect they stay version 2, and version 1 and 2 snapshots still restore.
- `runtimetest.Root(testing.TB)` builds a cached runtime root for GoSX and
  consumer tests. Tests can read compiled scripts and compressed sidecars
  without relying on committed JavaScript bundles.
- `audio.SFXConfig.Fallback`, an opt-in `audio.FallbackSource` hook that
  supplies mono float32 PCM for a clip with no asset, a failed load or a
  decode still pending. The default (nil) keeps today's behavior. The first
  miss for an id asks the source on the calling game goroutine and caches the
  uploaded buffer per pool, id and sample rate; `NewSFX` never calls it, and
  decoded assets take over on the next play. `SFX.PrepareFallback(ids...)`
  warms ids during loading. `audiohost.PCMHost` lets hosts take PCM buffers
  directly, which the browser host implements. GoSX ships no sounds; design
  them in Cicada.
- Lit2d reusable frame builder and wire format v1, with Go and strictly typed
  TypeScript decoders, Go-generated cross-language fixtures and decoder fuzzing.
  Frames carry scroll classes, sprites, light rows, layer references, casters,
  numeric environment deltas, overlay primitives and premultiplied UI updates.
- Pure-Go lit2d quality governor with high, med, low and flat tiers, a
  display-relative threshold, sustained-window hysteresis, emergency drops,
  ineffective-step recovery and scene-load upgrade probes with back-off.
- Pixel-art palette snapping in `render/palette`: sRGB/linear/Oklab conversion,
  reusable palette LUTs, allocation-free RGBA snapping with world-anchored 4x4
  ordered dither, and bake-time dither helpers. `engine.ScaleOf` scales default
  lengths and counts to the logical frame. Pixel-perfect surfaces letterbox at
  whole scales and smoothly downscale when the mount is smaller than the buffer.
  Adapted from pixelcore (MIT); see `THIRD_PARTY_NOTICES.md`.
- `palette.LUT.GPUSnap` exports the palette LUT as a 512 x 512 RGBA8 atlas (8 x 8
  tiles for a 64-cell LUT), a 256 x 1 palette row, the integer snap thresholds
  and exact-colour overrides. `GPUSnap.Pixel` is the scalar form of the rule the
  GPU grade pass will run; a test checks it against `palette.Snap` for all
  16,777,216 colours at all 16 Bayer cells. `render/palette/testdata/bridge-v1.json`
  holds shared vectors that `client/runtime/lit2d/palette-bridge.test.mts` also
  checks.

### Breaking

- New code should convert vessel layouts with `vesseldeck.FromLayout` in
  `m31labs.dev/gosx/scene/vesseldeck`. Direct calls to the deprecated
  `scene.VesselDecksFromLayout` still accept `vessel.Layout`. The compatibility
  function is generic, so an untyped function assignment needs an explicit
  type argument, as in `convert := scene.VesselDecksFromLayout[vessel.Layout]`.
  Both entry points share the conversion. Package `scene` stays independent
  of the vessel simulation.
- The engine and full WebAssembly runtimes no longer include the first-party Go
  GPU render path (`__gosx_render_engine_to_canvas`, `__gosx_pick_engine`,
  `__gosx_dispose_engine_renderer`, `__gosx_register_engine_rgba_texture`). No
  shipped browser script calls them. Build with `-tags gosx_native_render` to
  get them back (the native GPU parity e2e does).
- `gosx build` now builds for production by default: TinyGo runtime when
  available, Brotli and gzip copies, compiled island programs and prerendered
  routes. Use `--dev` for development assets; `--prod` is still accepted and has
  no effect. Without TinyGo or a usable prebuilt runtime, the build uses
  standard Go WASM, keeps production packaging and prints one warning line.
  Consumers that ran plain `gosx build` (bon-voyage `Makefile:229`, cicada
  `Makefile:194`) now get production output.

### Fixed

- Before its first `Set`, a struct signal (`signal.New` or `signal.NewShared`) now
  reads each field as the typed Go zero value: `""` for a string, `0` for a
  number, `false` for a bool, and an empty slice or map. Fields the initializer
  leaves out are filled from the Go type, resolved with the host type check
  (sibling files and imported packages included). Before, an island read every
  such field as the untyped `"0"`, so empty strings rendered `0`, a bool
  attribute rendered `"0"` instead of `"false"`, and `hidden={x.Get().N == 0}`
  was false (#996). If the type check cannot resolve the type, the initializer
  stays as written.
- CI: the full race run no longer times out in `cmd/gosx`. Four of the last five
  main runs hit the 60-minute package alarm, and the one pass took 2847s. It was
  not a hang: the production-build tests run Brotli quality 11 under `-race`.
  The new `go-race-cli` job (`make test-race-cli CLI_SHARD=0|1|2`) runs the
  package in three shards with a 40-minute alarm each.
- Scene3D model hydration no longer restages characters a command did not change.
  A command that rebuilds the hydration set (a new crowd batch, a replaced model
  list, a move of one model) restaged every skinned or animated model, so the
  renderers copied and uploaded every character's streams again and restarted
  every clip. On the same scene (45 skinned characters, 2,000 crowd instances), a
  crowd command's frame after commit fell from 55 to 6 ms on WebGPU and from 21 to
  5 ms on WebGL2, and the upload from 41.7 MB to 0.25 MB. An animated model whose
  declaration is unchanged keeps its staged objects and its playback record; the
  model a command changed is staged alone. Skinned models of one asset also share
  one bind-pose vertices object, so the GPU keeps one packed copy for all of them.
  Models with morph targets or attachments keep their own streams. A model that
  reached a pose through a clip, pose or computed-pose frame now keeps that pose
  through an unrelated rehydration instead of returning to its declared one.
  `scripts/scene3d-environment-swap-bench.mts` measures the frame that applies a
  batch of lighting, environment, venue and model commands, with device calls.
- WebGPU skinned rigs no longer stall the frame on which many of them first
  appear. A rig's skin input (72 bytes a vertex) was packed with one `DataView`
  write per field and uploaded in the first frame that drew it, so 50
  characters of 34,000 vertices cost one 190 to 200 ms frame (133 MB written to
  the GPU). The packer now writes through typed views and allocates nothing per
  vertex, and rigs drawn for the first time build in batches of at most 8 MiB
  of skin input a frame: the renderer returns `"pending"` (nothing drawn, as
  while pipelines compile) until every rig is ready, then draws them all in
  one frame, so a frame request still gets a complete frame. A frame that adds
  a few rigs stays under the budget and does not wait. A skin whose model and
  joint matrices equal last frame's no longer recomputes its bone matrices or
  calls `queue.writeBuffer`. Measured with the new
  `scripts/scene3d-skinned-rigs-bench.mts` (50 rigs, 20 to 60 joints, 2,000
  crowd instances) on the RTX 5070 Ti: the worst frame after the rigs arrive
  fell from 189 to 201 ms to 11 to 12 ms, the window's `render()` time from 190
  to 201 ms to 112 to 117 ms, and a scene with 25 of 50 rigs standing still
  made 32 buffer writes a frame instead of 57. The 25-rig case matters most
  for crowds of athletes that hold a pose. WebGL2 was not changed or measured.
- The rooms e2e test (`TestDocsRoomsDemoPlaysAFullRoundWithABot`) no longer
  fails when the client reports the zero room phase, `unknown`, before the
  room's first phase arrives. The phase-order check now skips a leading
  `unknown` as it already skipped a leading `lobby`. Seen on hosted CI as
  "phase order [unknown countdown running results]".

- The game-stress smoke test (`e2e/game_stress_e2e_test.go`) now waits for the
  engine to send the tick-300 state hash before it collects. On a slow runner
  the main-thread engine reached tick 300 after the fixed 12 s window ended, so
  the test read an empty hash and reported a false determinism failure.

- A page served without a runtime build (for example under `go test` or bare `go run`) again carries its data: the `gosx-manifest` JSON (commands, stores, signals, engines) and the document contract's feature paths stay in the HTML, with `bootstrapMode` set to `none`. Since `d6ee4a7612` the server dropped them along with the script tags, which broke consumer tests that read the manifest (cicada's shell tests). Executable runtime scripts, framework preloads and navigation tags remain gated on a runtime build. Same-origin binary island programs explicitly registered by the app keep their prefetch hints.
- `action.Typed.Handler` now queues the action's declared tags when the
  handler returns `action.Redirect(...)`. The redirect is a successful commit
  returned as an error, and `Handler` skipped tag invalidation on that path, so
  route modules that call `Handler()` directly served stale data after the
  redirect. `Call` and `ServeHTTP` already invalidated correctly.

- `engine.WindowToPixel` in stretch mode now maps Y with the vertical scale
  (it used the horizontal one), and points left of or above the surface now
  floor to negative pixels instead of truncating to 0.

- `gosx budget` saves on macOS: when two saves ran at once, the one that lost
  could fail with "output unavailable" instead of "budget file changed since
  it was read; re-run derive", because creating the shared lock file failed
  with ENOENT. The lock open now retries that error a bounded number of times.
  The `cmd/gosx` cache tests also no longer share `~/Library/Caches` between
  runs on macOS.

- The native renderer (`render/bundle`) now draws on WebGPU. Its lit shader
  sampled the normal map after a per-pixel early return, which Chrome rejects,
  so every lit pipeline was invalid. Its shadow pass kept OpenGL's -1..1 depth,
  which WebGPU clips, so no caster reached the shadow map. A new e2e test
  (`TestNativeGPUShaderParity`) renders lit, shadowed and instanced scenes on a
  GPU and compares them with the headless renderer: 0.58% to 0.84% of pixels
  differ by more than 8/255.
- Template expressions now evaluate the same on the server, in transpiled Go
  and in the island VM. Integer literals follow Go rules (`012` is 10, and
  `0x`, `0o`, `0b` and `_` work); indexing a string gives its byte, as in Go;
  an out-of-range index gives the element type's zero (`false`, `""`, byte 0)
  instead of a panic in transpiled Go or `"0"` in the VM. The VM now rejects
  signal `Update` transforms with a diagnostic instead of treating them as
  `Set`.

### Changed

- Scene3D scene build and plan cost less per frame when most of the scene is
  unchanged. A frame that replaces a few ordinary objects (a patched mover) no
  longer re-walks every crowd agent: the crowd partition now reuses its last walk
  when only non-agent entries of the object list changed, instead of whenever the
  scene object table was untouched. `applySceneObjectPatch` keeps the replaced
  object's material profile cache (the cache still checks every input before
  reuse), so a patched object no longer rebuilds its profile and key. The planner
  keeps one signature digest per retained mesh record, checked against the
  record's fields and matrix before reuse, and `sceneAffineDeterminant` without
  an output buffer no longer builds a 12-entry array. Output is unchanged:
  `scene3d-build-diff-skip.test.ts` and the new cases in
  `scene3d-frame-scans.test.ts` cover the determinant, the digest and the crowd
  reuse. On a synthetic scene of 62 skinned figures, 40 props and a 2800-agent
  crowd (Node, per frame, median) the build and plan together went from 1.27 ms to
  0.59 ms when 44 objects are patched each frame, and from 0.63 ms to 0.39 ms when
  only the table revision moves.

- Scene3D pose maths and animation graph feedback cost less per frame. A
  sampled clip model whose layers, joint scales and placement repeat reuses its
  joint matrices instead of sampling again, and an animation graph model with no
  IK, look-at or spring chains does the same when a frame repeats its data and
  the model has not moved; both results equal a full evaluation bit for bit.
  `animgraph.Dispatch` now reads every model's feedback from one buffer that
  `dispatchAnimationFrame` fills, instead of one `animationFeedback` call per
  model (a runtime without batching still works). Measured in Node with a
  22 moving plus 40 held model scene, the frame apply drops from 748 to 267
  microseconds, and `Dispatch` of 62 models from 213 to 48 microseconds.
  New `animationFeedbackBatch` function; no breaking change.
- The WebGPU renderer reuses per-object uniform work between frames. Skinned
  bone matrices are built with one read of the model matrix per object and a
  finite-number fast path per joint (the old path called `sceneNumber` about 80
  times per joint); `sceneWebGPUObjectReflected` and `webGPUObjectIsSkinned` are
  read once per frame per draw record; the shadow arena keeps a CPU mirror, so a
  caster whose light-times-model matrix did not change writes nothing; changed
  material-frame and arena slots upload in a few merged runs instead of one
  `writeBuffer` each. `sceneAffineDeterminant` no longer allocates. Output is unchanged: `scene3d-webgpu-uniform-reuse.test.ts` checks
  bone, model and caster bytes each frame, and
  `client/js/scene3d-renderer-uniform.bench.mts --digest` gives identical
  uniform and dynamic-offset digests before and after for 100 frames.
- Smaller WebAssembly runtimes (TinyGo 0.41.1, `gosx build-runtime`, bytes raw
  and brotli). Engine 1,640,836 and 502,375 to 1,226,117 and 390,136; full
  2,171,988 and 642,900 to 1,762,534 and 532,767; islands 701,584 and 232,053 to
  653,057 and 217,081; collab 990,463 and 326,507 to 942,167 and 308,560. The
  core runtime stays at 653,061 and 217,106. The islands and collab runtimes
  now leave out the scene and motion code the way core does.
  `scripts/check-wasm-size.sh` budgets drop to match, gain an engine raw and
  brotli budget, and fail if the core closure imports `motion`, `det`,
  `render`, `scene` or `physics`, or if the engine runtime links `jsgpu`.
- A Scene3D page with a material motion program now loads the engine runtime
  (the smallest one with the Scene3D feature) instead of core, because only
  those runtimes export `__gosx_motion_*`.
- No JavaScript bundle is committed under `client/js`: the 76 bundles, their
  source maps and their `.gz` and `.br` sidecars (300 files, 26.7 MB) are gone.
  `gosx build` and `gosx dev` compile them into a cache, and
  `client/runtime/bundle.lock.json` records each digest. Tests read built output
  through `runtimetest` (Go) and `client/js/built-runtime.ts` (Node).
  `go run ./cmd/buildbootstrap --emit DIR` writes the bundles for the release
  archive; `scripts/package-browser-runtime.py pack` takes them with `--js-dir`.
  `examples/game-stress` serves bundles from `-runtime DIR`, or compiles them at
  start, and its e2e variable `GOSX_STRESS_CLIENT_ROOT` is now
  `GOSX_STRESS_RUNTIME_DIR`.
- hls.js 1.6.15 and boytacean 0.13.2 are no longer committed. `vendor.lock.json`
  (`internal/vendorlock`) pins each npm tarball by URL and SHA-256, and each
  shipped file by SHA-256. `gosx build` and `gosx dev` download a tarball once
  into the runtime cache (`<cache>/vendor/<name>-<version>/`), verify it, and
  stage the files with their LICENSE under `dist/vendor/`. hls.js is fetched
  unless `build.runtime.exclude` lists `video`; boytacean only when the app
  imports `gameboy`. The staged bytes, served paths and `videoHLS` integrity are
  unchanged. `gosx build --offline` reads the cache only and fails with the
  missing URL on a miss. The browser-runtime release archive no longer carries
  `client/js/vendor/hls.min.js`.
- GoSX builds against Selena v0.7.0, which adds named fragment outputs and
  fragment depth to mesh and screen materials. Existing materials compile
  unchanged.
- The server reads navigation, host scripts, inspectors, YouTube audio and the
  audio worklet from the CLI runtime build manifest. Cached old script URLs
  receive current bytes with revalidation when their original file is gone.
  Without a runtime build, pages omit runtime scripts and the server logs one
  instruction to run `gosx dev`. `NavigationRuntimePath` is now a generated
  constant; `worklet.Path()` also uses a URL generated from the bundle lock.
  `worklet.Source()` is deprecated and remains available until host embeds go.

- The game clock's scaled-delta arithmetic no longer fuses multiply-add on
  arm64. Replays recorded on Apple Silicon at a non-unit time scale may differ
  by one nanosecond step from earlier versions; arm64 now matches amd64 and
  wasm.
- The generated `run.sh` sets `GOSX_ENV=production` unless the caller set it, so
  the server stops re-reading `build.json` on each request.
- Public stylesheets get content-hashed copies with Brotli and gzip copies at
  build time. The starter links its stylesheet through `App.PublicAssetURL`, and
  the server sends hashed copies with a one-year immutable cache header, so a
  repeat visit no longer revalidates the render-blocking stylesheet.
  `gosx deploy check` verifies the hashed copies.
- Generate Scene3D tone-map composition and bloom extraction from shared Selena
  post sources for browser and native rendering. Replace the shader drift guard
  with byte-equality checks while preserving each renderer’s display contract.
  Browser tone mapping presents the generated shader directly and caches steady
  post uniforms. NVIDIA comparison records nine one-level channel differences
  out of 3,780, all reproduced by the former shader without its rounding wrapper.
- Framework chunks share the script loader in the earliest host bundle, preserving
  CSP nonces, integrity, ordered loading, retries and error reports.
- Page manifests and prerendered build routes list their Scene3D lazy chunks.
  The wire gate counts manifest-only chunks against each route’s lazy budget.

## v0.62.0

This release lands the v0.62 Scene3D stack (lazy WebGPU feature chunks, instanced-mesh TAA motion vectors, one shared cull shader for both renderers), replaces two internal codenames with descriptive names, and adds release gates for package tiers, consumer use and evidence. Read **Breaking** before upgrading: exported names changed, and `host-compat.js` must load before `bootstrap.js` on pages that load the runtime by hand.

### Changed

- Scene3D lazy chunk metadata and build sources now share one Go registry.
  The generated browser copy is checked by `cmd/buildbootstrap --check`;
  existing chunk URLs and exported APIs remain compatible.


### Breaking

- Replace the former internal names in application code and build configuration:
  - replace `AllMoonshotFeatureKeys` with `AllLazyFeatureKeys`.
  - replace `AppendMoonshotChunkDataAttrs` with `AppendLazyChunkDataAttrs`.
  - replace `DetectMoonshotChunkFlags` with `DetectLazyChunkFlags`.
  - replace `DetectMoonshotFeatures` with `DetectLazyFeatures`.
  - replace `DevtoolsLanternPath` with `DevtoolsInspectorPath`.
  - replace `DevtoolsLanternScriptTag` with `DevtoolsInspectorScriptTag`.
  - replace `DisableLantern` with `DisableInspector`.
  - replace `FormatMoonshotChunkDataAttrs` with `FormatLazyChunkDataAttrs`.
  - replace `HasAnyMoonshotChunkFlag` with `HasAnyLazyChunkFlag`.
  - replace `LookupMoonshotChunkSpec` with `LookupLazyChunkSpec`.
  - replace `MoonshotChunkElioSynth` with `LazyChunkElioSynth`.
  - replace `MoonshotChunkElioVFX` with `LazyChunkElioVFX`.
  - replace `MoonshotChunkGI` with `LazyChunkGI`.
  - replace `MoonshotChunkGPUBVH` with `LazyChunkGPUBVH`.
  - replace `MoonshotChunkHairSSS` with `LazyChunkHairSSS`.
  - replace `MoonshotChunkPathTracer` with `LazyChunkPathTracer`.
  - replace `MoonshotChunkPipelineIDBCache` with `LazyChunkPipelineIDBCache`.
  - replace `MoonshotChunkSpec` with `LazyChunkSpec`.
  - replace `MoonshotChunkSpecs` with `LazyChunkSpecs`.
  - replace `MoonshotChunkTAAU` with `LazyChunkTAAU`.
  - replace `MoonshotChunkVSM` with `LazyChunkVSM`.
  - replace `MoonshotChunkVisBuffer` with `LazyChunkVisBuffer`.
  - replace `MoonshotChunkWorldStream` with `LazyChunkWorldStream`.
  - replace `MoonshotFeatureElioSynth` with `LazyFeatureElioSynth`.
  - replace `MoonshotFeatureElioVFX` with `LazyFeatureElioVFX`.
  - replace `MoonshotFeatureFlags` with `LazyFeatureFlags`.
  - replace `MoonshotFeatureGI` with `LazyFeatureGI`.
  - replace `MoonshotFeatureGPUBVH` with `LazyFeatureGPUBVH`.
  - replace `MoonshotFeatureHairSSS` with `LazyFeatureHairSSS`.
  - replace `MoonshotFeaturePathTracer` with `LazyFeaturePathTracer`.
  - replace `MoonshotFeaturePipelineIDBCache` with `LazyFeaturePipelineIDBCache`.
  - replace `MoonshotFeatureTAAU` with `LazyFeatureTAAU`.
  - replace `MoonshotFeatureVSM` with `LazyFeatureVSM`.
  - replace `MoonshotFeatureVisBuffer` with `LazyFeatureVisBuffer`.
  - replace `MoonshotFeatureWorldStream` with `LazyFeatureWorldStream`.
  - replace `MoonshotFeatures` with `LazyFeatures`.
  - replace `MoonshotProps` with `LazyFeatureProps`.
  - replace `ParityProfileMoonshotFull` with `ParityProfileAllLazyFeatures`.
  - replace `ParseMoonshotFeatures` with `ParseLazyFeatures`.
  - replace `ResolveMoonshotChunkURLs` with `ResolveLazyChunkURLs`.
  - replace `ResolveMoonshotChunkURLsWithIntegrity` with `ResolveLazyChunkURLsWithIntegrity`.
  - replace `ResolveMoonshotChunks` with `ResolveLazyChunks`.
  - replace `ResolvedMoonshotChunk` with `ResolvedLazyChunk`.
  - replace `Scene3DMoonshotChunkFlags` with `Scene3DLazyChunkFlags`.
  - replace `ServeDevtoolsLantern` with `ServeDevtoolsInspector`.
  - replace `GOSX_NO_LANTERN` with `GOSX_NO_INSPECTOR` to disable the inspector.
  - replace `GOSX_DEV_LANTERN` with `GOSX_DEV_INSPECTOR` for the dev inspector toggle.
  - replace `gosx_lantern` with `gosx_devinspector` in build tags.
  - replace `/gosx/devtools-lantern.js` with `/gosx/devtools-inspector.js` when serving the inspector manually.
  - replace `/gosx/dev/devtools-lantern-motion.js` with `/gosx/dev/devtools-inspector-motion.js` for motion studio scripts.
  - replace `data-gosx-dev-lantern` with `data-gosx-dev-inspector` for inspector script markers.
  - replace `__gosx_lantern` with `__gosx_inspector` for inspector integrations.
  - replace `moonshot-full` with `all-lazy-features` for the desktop parity profile.
  - replace `/demos/moonshot` with `/demos/showcase` in links and route integrations.
  - replace `/demos/moonshot/archipelago` with `/demos/showcase/archipelago` in links and route integrations.
  - replace `/demos/moonshot/arena` with `/demos/showcase/arena` in links and route integrations.
  - replace `/demos/moonshot/configurator` with `/demos/showcase/configurator` in links and route integrations.
  - replace `/demos/moonshot/studio` with `/demos/showcase/studio` in links and route integrations.
  - replace `m31labs.dev/gosx/examples/gosx-docs/app/demos/moonshot` with `m31labs.dev/gosx/examples/gosx-docs/app/demos/showcase` in imports. The package is now named `showcase`.
  - replace `docs/moonshot-guide.md` with `docs/lazy-scene3d-features.md` in documentation links.

The renamed developer options are `cmd/gosx.DevOptions.DisableInspector` and `dev.Server.DisableInspector`. These are clean pre-v1 API breaks; update callers before upgrading.

### Scene3D (WebGPU)

- Native and browser instanced frustum culling now compile the same Elio kernel. The asset generator checks both shader copies and the clustered-light kernel for stale output.
- Add opt-in `scene.TAA.TrackInstances` motion vectors and reactive masks for moving instanced meshes on WebGPU and WebGL2.
- Optional WebGPU feature chunks load only when a scene asks for them: a ReSTIR path tracer with an SVGF denoiser, radiance-cascade and DDGI global illumination, a visibility buffer, virtual shadow maps, temporal upscaling (TAAU), and hair and subsurface shading. The renderer calls them through one dispatch; a scene that names none of them downloads none of them.
- `InstancedMesh` accepts custom buffer geometry, and animation graphs can hold 16 layers (was 8).
- Shadow atlas reuses the first shadow map's texture and sampler, so a lit WebGPU material stays within 16 fragment textures.
- 64-bit floating-origin rebasing and world streaming with HLOD and octahedral impostors (`scene/world_stream.go`).

### Islands, server and tooling

- AOT WebAssembly islands can be emitted and hydrated directly. The default island backend is still `vm`.
- Server-side rendering can stream: the page shell is flushed before slow content (`server/stream.go`). Builds can also write edge SSR bundles.
- The motion studio previews animation timelines, easings, springs and staggered motion, and writes edits back to source with revision checks and undo/redo. Motion instrumentation and the studio overlay are excluded from production builds unless built with `-tags gosx_devinspector`.
- OpenTelemetry `traceparent` is propagated, and the LSP understands Selena and Elio files.

### Engine systems (new, not yet on a default path)

These packages are tested in-repo, but nothing in the default runtime calls them yet; a game opts in by calling them directly.

- `physics`: conservative-advancement continuous collision (`StepDynamicCCD`; `World.Step` still uses the existing sweep) and active ragdolls.
- `motion`: motion matching and full-body IK; a 3D navmesh with RVO2 avoidance.
- `netplay`: N-player rollback sessions with a 128-tick replay window (`NewNPlayerSession`).
- `game/audio`: an AudioWorklet binaural renderer using a spherical-head model with raycast occlusion.

### Bundles and loading

- If `bootstrap.js` runs before `host-compat.js`, it warns that the runtime did not start and tells you to load `host-compat.js` first. Evaluation remains safe.

- The browser runtime is split further into lazy chunks: six Scene3D chunks (including the WebGPU water renderer), the navigation companions and video load only when a page uses them. Across the docs routes, eager JavaScript budgets fell about 17% and lazy JavaScript budgets rose about 27%; the wire gate records the new limits.
- Every Scene3D runtime source is now listed in the Scene3D type check (strict mode is still off).
- Islands can use the AOT or automatic backend with lazy hydration, and pages that only use AOT islands no longer load the shared VM runtime.

### Networking and game

- `hub/webtransport` (its own module) serves hub sessions over WebTransport on QUIC and HTTP/3.
- `room` gains area-of-interest filtering and server rewind; `game/netsync` interpolates remote state.

### Behaviour changes

- Expression arithmetic, scalar comparison, numeric string equality, truthiness and scalar text formatting now share one internal kernel across route rendering, generated Go and the browser VM. The VM now accepts complete numeric strings in equality comparisons, preserving integer identifiers above 2^53 and rounding fractional strings at the compared float's precision. Invalid or unbounded numeric strings never equal a number.
- Out-of-range slice reads in file routes and generated Go now return the element's zero value: an integer slice renders `0` where a file route previously rendered empty text and generated Go panicked. The VM keeps its zero fallback. Runtime division by zero in generated Go now also returns zero, matching route and the VM.
- Scalar nil expression text in generated Go is empty. Named string values use the same truthiness rules as ordinary strings: `""`, `"0"` and `"false"` are false.
- **Breaking: `host-compat.js` must load before `bootstrap.js`.** The bootstrap now reads browser compatibility from a separate script, `host-compat.js`. Pages rendered by GoSX (`island.Renderer` and `server`) emit it automatically at `runtimehost.HostCompatibilityAsset.Path`. A page or static build that loads `bootstrap.js` by hand must also serve `host-compat.js` and load it first; without it the bootstrap stops before starting the runtime. Known consumer to migrate: bon-voyage's static browser build copies only `bootstrap.js` and `patch.js`.
- **`game.Runtime` snapshots are binary by default when a `physics.World` is attached** (a `GSXP` payload). Set `Config.JSONSnapshots` or use `game.JSONSnapshotCodec()` to keep JSON. Restoring a snapshot accepts both formats.
- `physics.HingeConstraint` now limits its motor by `MaxMotorTorque × dt` per step. Before, it clamped the accumulated impulse to `MaxMotorTorque` itself, so a motor's strength depended on the step rate. Hinge motors with a torque limit now move differently; `physics/testdata/parity/constraint_chain.json` was regenerated for this.

### Game kit

- `actions.AttachTouch`: a held on-screen button survives its element being replaced. The hold belongs to the control's name (`data-gosx-hold`) and the finger: when a page rewrites the panel the button sits in, the hold goes on at the new element of the same name, with one press and one release and the whole held time, and it is cancelled only if no such element is in the document at the end of that frame. Before, the lost pointer capture cancelled the hold. A stick still cancels. See "A hold through a re-render" in the game kit guide.

## v0.61.0

### Scene3D, WebGPU, WebGL2 & Engine Runtime
- **WebGPU render graph & volumetrics (`scene`, `webgpu`):** Added a declarative render-graph DAG and 3D froxel volumetric lighting/fog pass, alongside clustered many-lights (`FeatureManyLights`), GTAO ambient occlusion, SSR reflections, shadow atlas tiling, RCAS sharpening, temporal upscaling (`FeatureTemporalUpscale`), and Weighted Blended OIT (`WBOIT`).
- **Physical PBR lobes & glTF extensions (`scene`, `gltf`):** Added extended PBR lobes (dispersion, anisotropy, iridescence, clearcoat, sheen, specular, emissive strength, volume scale), indexed glTF decoding with `EXT_meshopt_compression` and worker decode, double-sided normals, culling, and HDR pipeline upgrades.
- **WebGL2 VAO/UBO turbo & feature parity (`scene3d/webgl`):** Added a WebGL2 VAO cache, `std140` uniform buffer objects, and multi-draw batching, plus parity passes for Extended PBR, GTAO, SSR, Shadow Atlas, and WBOIT.
- **Zero-copy binary command ring & worker offload (`engine`, `scene`, `runtime/host`):** Added zero-copy `SharedArrayBuffer` / binary command ring buffers (`engine.Ring`, `scene.CommandRing`, engine worker dispatch) and Three.js parity benchmark suite (`perf/scene3d_bench`).

### Selena, Elio & Asset Pipeline
- **Selena Surface v2 & displacement (`scene`, `scene3d`, `selena`):** Added first-class Selena Surface v2 PBR interop, Wave B material lobes, shader cache warmup, and `selenaDisplace` wiring on WebGPU and WebGL2.
- **Elio ComputeGraph & live resource bus (`scene3d`, `elio`, `render`):** Wired generic `ComputeGraph` execution and `gosx:elio` live resource bus integration.
- **Asset pipeline (`assetpipe`, `cli`, `game`):** Unified `ExecuteOptions.Texture`, added ETC2 block texture support, `GoSXMipChain` BC7 mip streaming (`FeatureMipStreaming`), IBL probe baking, GLB image stripping, `audiobake.BakeDir`, cache tiers, mobile ETC2/ASTC & Safari tiering, 3D audio DSP & streaming, and `gosx assets execute`.

### Animation, Physics, Tooling & Core Security
- **Motion & Physics (`motion/animgraph`, `physics`):** Added morph tracks, root-motion delta extraction, spring bones, Go FK evaluation, and T/A-pose retargeting; hardened physics DBVH, extended CCD, NGS/ragdoll joints, binary snapshots, and terrain `SetHeight`.
- **Developer experience (`dev`, `lsp`, `lantern`):** Sped up the `gosx dev` loop with an interactive Lantern inspector, restricted GSX LSP prop dot completion to current-file components, and extended Chrome/CLI ergonomics.
- **Server, docs & security (`server`, `examples/gosx-docs`, `game`):** Exported `server.WithISRBypass` / `server.HasISRBypass` for trusted middleware ISR bypass while rejecting untrusted `X-GoSX-ISR-Revalidate` HTTP headers, hardened CRDT sync, sanitizer, CSS scoper, dev SSE, rollback physics, game audio/replay, and updated `/capabilities` and `docs/scene3d` documentation.
- Link the rooms demo card and its "See it live" pairing to the rooms guide at `/docs/guides/rooms`. The game performance guide now summarizes what to expect from the stress scene instead of listing every run.

### Breaking changes and migration

- `game/focus`: `Scope.Accept` with no stop focused now gives the focus to the first stop and presses nothing; a second `Accept` presses it. Before, the first press clicked the first stop. A page that relied on the old press now needs one more confirm.
- Look change for native preview images (#866): the headless device's lit path now follows the lit WGSL in `render/bundle/lit.go`. It shades with the inverse-transpose normal times the sign of the model determinant, so normals are right under non-uniform or mirrored transforms, and it discards fragments whose screen winding disagrees with that sign, so back faces no longer draw. A real GPU already discarded those fragments. Two golden images changed, `mat-opacity-alpha` and `mat-opacity-additive` in `scene/harness/testdata/matrix`: 3 of 6,144 pixels each, at the silhouette of a translucent sphere, where its back hemisphere used to blend. Unlit and shadow-depth drawing still fill both windings; the shadow WGSL discards by orientation and the headless shadow pass does not yet.

### Scene3D and Selena

- `scene.Surface.FrameStats` gains `PendingResources`, `FailedResources`, `CompleteFrames` and `FirstCompleteFrameMs`, and `scene.Surface.OnFirstCompleteFrame` calls a handler on the first frame submitted with nothing pending (once per start of the count: after mount, a context loss or a renderer swap). A page can hold a still image until its 3D scene is ready instead of guessing. Pending counts textures still loading, models still hydrating, shader programs and pipelines still compiling (shader warmup included) and an image-based light still being built; a resource that failed for good counts in `FailedResources` and is not pending, so a missing file never holds the page. The mount handle's `getFrameStats()` returns the same fields and the mount dispatches `gosx:scene3d:first-complete-frame`. See `docs/scene3d-readiness.md`.
- A texture a Selena shader loads by URL is now sampled with 8x anisotropic filtering on WebGPU, as a standard material's texture already was and as WebGL already did on its shared texture upload. Before, a generated ground or cloth texture blurred at a grazing angle on WebGPU only. This changes WebGPU pixels for existing pages that use a Selena material with a vertex stage or a custom fragment: far texture detail is sharper at grazing angles; colour is unchanged.
- `scene.SetPostEffectParamsCommand` (command 17) changes a built-in post effect's numbers in a running scene without replacing the chain: depth of field's `focusDistance`, `aperture` and `maxBlur`, and the tone mapper's `exposure`. It rides the diff protocol beside `SetPostUniformsCommand` and batches with other commands. A patch builds no pipeline, shader module or render target (Node tests count them over 120 patched frames on the fake GPU and fake GL). A parameter that would change shader text, an unknown parameter or a value that is not above zero fails by kind and name at the Go call; a patch for a kind the chain does not hold counts in `data-gosx-scene3d-post-effect-patch-misses` and warns once. See `docs/scene3d-post-effect-params.md`.
- When adaptive quality suppresses post effects, a chain with `smaa` and tone mapping now keeps an FXAA pass in its place, as a chain with `taa` already did. Before, SMAA's edges came back raw exactly when the GPU was struggling. A chain that already has `fxaa` gets no second one.
- `animgraph.TwoBoneIK` can aim its end bone. Declare `PalmAxis` (the palm's direction in model space at the bind pose) with `MaxSwing`, `MaxTwist` and `ForearmTwist` (radians from rest), then send `Instance.SetIKEndNormal(chain, normal, weight)` with the reach. After the reach, and after every layer, the browser turns the hand toward the normal inside those limits and gives the twist the wrist cannot take to the forearm; the wrist does not move. `animgraph.AimEnd` is the same step in Go. A graph with no `PalmAxis` keeps its rig JSON, rig hash and frame bytes: the frame uses a new IK flag bit (16) and the rig JSON adds `palm`, `swing`, `twist` and `forearm` only for a chain that declares a palm. The animation chunk grew by about 2.0 kB raw (0.7 kB gzip, 0.6 kB Brotli); its size targets rose to the lowest values that keep the measured size inside the hard limits. See "Aiming an end bone" in `docs/scene3d-animation.md`.
- `ModelPatch.Visible` and a patched `Scale` now hide an animated or skinned model. They only reached a static model's objects, so a hidden player still skinned, drew and cast a shadow.
- `scene.Surface.FrameStats` reads a frame meter the mount keeps over its last 120 drawn frames: frames a second, the mean and 95th percentile of the time between frames, of the main thread's work a frame (the engine's frame hook included) and of the GPU's time a frame, which renderer draws on which GPU, and the quality tier the governor chose. A game shows it to the player, so a machine nobody else has measured reports its own numbers. The mount handle's `getFrameStats()` returns the same record, and `client/browser.UserAgent` names the browser for such a report. See "A frame-rate readout for the player" in `docs/engine-frame-loop.md`.
- `assetpipe/author.Shell.Surface` joins shells into one surface for shading: shells that name the same non-empty `Surface` share a normal wherever their vertices lie at one place, as a seamed stack's two seam columns already do, and each shell keeps its own UVs. Two pieces lofted ring on ring (a seat and the legs that hang from it) then show no crease where they meet. Shells without a `Surface` write the same bytes as before.
- `scene.Model.JointScales` scales joints of one model's skin by name, so models that share one GLB and one rig can differ in the size of a part (a larger head on a heavier body). Each factor multiplies the joint's scale on top of the pose, on the animation graph, the sampled-clip and the general pose paths, and carries the joint's vertices, its attachments and the joints below it. `ModelPatch.JointScales` changes them on a mounted model on the next frame. See "Bigger or smaller parts" in `docs/scene3d-animation.md`.
- `scene.Model.Attachments` fixes the meshes of another glTF to one joint of a skinned model: gear authored where it sits on the bind pose is bound wholly to that joint and posed by the same joint matrices on the GPU. A piece without a `Material` draws with the model's own; `ModelPatch.Attachments` shows and hides pieces of a mounted model, and `ModelPatch.Uniforms` sets material values (a Selena material's params) per model. `assetpipe/author.PropSet` writes a file of named unskinned gear meshes. See "Gear on joints" in `docs/scene3d-animation.md`.
- `scene.Model.MorphWeights` gives a model its own morph-target weights, by target name, so models that share one GLB can have different bodies. Every model with weights and the same `Src` shares one loaded copy that keeps its targets, and each folds its own weights into its own vertices before skinning. `scene.PatchModelsCommand` (command 16) changes a mounted model's weights, scale and visibility on the next frame without loading it again. `assetpipe/author` writes a morph target that moves under two thirds of the vertices as a sparse accessor, and `gltfedit` reads and writes sparse accessors (`AddSparseAccessor`). See "One model, many bodies" in `docs/scene3d-animation.md`.
- Scene3D v1 corpus row `ordered-post-custom-uniforms` is now `enforced` (#866). Two Node tests in `client/js/runtime-20-scene-shaders-custom-post.test.js`, one for WebGPU and one for WebGL2, run a custom pass, tone mapping and a second custom pass, check they run in declaration order, and send a live uniform patch through `SCENE_CMD_SET_POST_UNIFORMS`. The next frame uploads the new value and builds no new shader module, pipeline or program. The tests run against fake GPU devices, not a real GPU, and cover custom passes around tone mapping.
- Scene3D v1 corpus row `native-preview-degradation` is now `enforced` (#866). `render/bundle.PostEffectDiagnostics` reports every custom post pass the native renderer does not run, one diagnostic per pass in declaration order: `scene.native.custom_post_passthrough` for a pass with WGSL (the headless device draws it as an identity passthrough) and `scene.native.custom_post_skipped` for a pass without WGSL. `scene/preview` returns them in `Result.Bundle.Diagnostics`, so `gosx scene` shows them. A specular bloom finding no longer hides later findings, and the preview now reports only the post effects it renders (none with `DisablePostFX`, and those added by `RenderJSON`). Pixels do not change.
- Scene3D v1 corpus row `nested-group-scale-pick` is now `enforced` (#866). The Go test `TestHeadlessNestedGroupScaleNormalsWindingAndPick` renders nested scaled groups on the headless device and checks normals, winding and pick under a non-uniform scale, a reflection and a nested uniform scale. The hosted-browser proof now picks at a pixel only the scaled triangle covers, so it fails if the pick ignores the scale; the expected point and depth come from `client/js/testdata/scene3d-affine-pick-geometry.cjs`. The browser fixture still uses one hand-written parent matrix, not nested groups.
- `CustomPost.Stage` documentation corrected (#866). `Stage` is reserved: no renderer reads it; the browser backends and the native renderer run custom passes in declaration order, so declare a pass before or after `Tonemap` to place it. No behaviour change.
- `README.md` and `examples/desktop-app/README.md` corrected (#866). The desktop shows Scene3D in the system webview through the browser backends; the pure-Go renderer is a CPU rasterizer behind `scene/preview`, with no native GPU device. The macOS list now includes the file dialogs and the typed bridge, which work.
- Scene3D no longer rescans the scene in a frame where nothing it reads changed (#829). The crowd batcher reuses its last walk while the object list and its agents are unchanged, the focus proxies keep the interactive objects until one is added, replaced or removed, and WebGPU keeps the result of the water-manifest scan. In the game stress scene (22 skinned figures, 40,000 crowd figures) on an NVIDIA RTX 5070 Ti with WebGPU, main-thread time fell from 15.2 / 17.0 ms to 2.2 / 3.4 ms per frame (p50 / p95); the full table is in `docs/game-performance.md`. With `scene.GPUDriven` crowds on WebGPU, the crowd frustum culls now run in their own command buffer, submitted before the frame's, so the reported `gpuMS` no longer counts them.
- A scene that fell back from WebGPU to WebGL2 no longer draws a blank canvas. The WebGL renderer called `uv1.use`, `uv1.bind` and `uv1.dispose` on a stub the WebGPU renderer had left without them (#853).
- The particle compute shader no longer declares the reserved WGSL word `meta`. Go tests now guard WGSL embedded in Go against reserved identifiers.
- WebGPU auto exposure compiled again. Its measure shader declared `let target`, a reserved WGSL word that Chrome rejects, so any scene that set `Environment.AutoExposure` fell back to WebGL2. A new test scans the Scene3D runtime's WGSL for reserved words (#851).

### Game input

- `game/focus`: `Scope.Scroll` now scrolls the first scrolling descendant of the open dialog or `Root` when the focused control has no scrolling ancestor, such as a footer button beside a scrolling body.
- `game/focus`: Left and Right on a focused select or range input step its value (`input` then `change`) and leave the focus, and `Scope.NoStep` turns that off. `Scope.Scroll` and `ScrollDelta` let a stick scroll a dialog or table. `summary` joins `DefaultControls`, so a controller can open a `<details>` row. `browser.Element` gains `ScrollTop`, `SetScrollTop`, `ScrollRange` and `OverflowY`.
- The capture clock (`game/loop`, build tag `gosx_capture`) now starts a film on a whole fixed step. When the host first takes the clock (`data-gosx-capture-step`), the share of a step the page had gathered on its own time is dropped (`game.Runtime.AlignStep`, `game.Clock.AlignStep`), so every granted frame of a take lies at the same share of a step (`Frame.Alpha`) on every page. Before, that share was whatever the page's own frames left, and it stayed for the whole take: two pages filming one seeded play drew every pose and camera up to a step apart (measured on a game page: two runs of one play, alpha 0.80 and 0.19, cameras apart by up to 0.36 yd on 109 of 240 frames). Giving the time back and taking it again aligns again. `TestCaptureClockStartsOnAStep`.
- `actions.Ticks` hands a Map's edges to a fixed-step simulation: every press and release reaches exactly one step, in order, with the release's `Tapped`, `Canceled` and `HeldFor`; `Pulse` sends page commands to the next step; `actions.Flick` turns a stick into one-shot directions. The Map now resolves a release before the next press when a key is let go and pressed again between two frames, and a context leaving the stack with an action held releases it as canceled once.
- `ActionDef.Repeat` and `State.Repeated` repeat a held button on the Map clock. `Map.SuppressHeld` withdraws every held input until it is let go; `Map.Neutral(Rest)` reports whether every input is at rest.
- Fix: a key pressed and released between two frames just before a context change no longer swallows the next press of that key.
- `actions.ParsePadID` reads a pad's vendor, product, maker and button style from Chrome, Firefox and Safari ids; `PadStyle` gains `PadNintendo` (the existing styles' `Label` results are unchanged); `ButtonName`, `ButtonGlyph` and `KeyGlyph` give short names and drawing hints.
- `PadPoller.PollStates` polls a list read once. A pad that leaves, a new id in a slot, or a button list that shrinks now releases what was held as canceled. A value that creeps by less than the poller's epsilon per poll still arrives, and rest is always sent.
- `GamepadReader` reads a slot's id and mapping again after a `gamepadconnected` or `gamepaddisconnected` event, so a pad that takes another's slot between two polls is reported with its own id.
- `actions.Tee` feeds several sinks from one keyboard or pad poll.
- New packages: `game/actions/hand` (the device in hand), `game/actions/prompt` (control prompts and glyph markup for that device), `game/actions/seats` (claim by press, loss and reclaim, held-input disarming for local multiplayer) and `game/focus` (gamepad focus walking and menu, slider and button activation on GoSX pages).
- Fixed-step input pieces in `game/actions`: `Queue[T]` holds one command per step and keeps a second press for the next step instead of replacing the first; `Releases` fires a button on its release, with `Tapped` telling a tap from a hold, and ignores a release the player did not make; `Prefix` is a button that changes the next press, held with it or pressed just before it, with no time window. `seats.Only` feeds a sink only the events of the device that holds one seat (a co-op captain's call sheet), and lets go of what the previous device held when that changes.
- `focus.When` focuses a control once an island has drawn it (one request at a time, tried once per frame through `focus.Step`), and `focus.Keep` rewrites a panel's markup and puts the focus back on the same control or the panel's main button. `focus.Ready` is the one test for "in the page, enabled and drawn".
- `browser.SaveFile` hands the viewer a file (the browser downloads the bytes under a name), and `browser.OpenFile` shows the file picker and reads the chosen file whole, on its own goroutine, with `ErrNoFile` when the picker closes empty and `ErrFileTooLarge` over `FileRequest.MaxBytes`. Neither runs Go code inside a call into JavaScript. See "Files the viewer keeps or brings" in `docs/browser-services.md`.

### Server and islands

- Mounts under `/gosx/` take precedence over the runtime handler for matching paths, including runtime assets (#880). Use exact paths or a narrow prefix.

- Script preload hints carry the request nonce under a nonce-based Content-Security-Policy (#857). Every `<link rel="preload" as="script">` that the runtime head and file routes emit (feature bundles, required chunks, Scene3D scripts) now has the same per-request nonce as its script, so Chromium no longer blocks the preload and reports a violation under `script-src 'nonce-…' 'strict-dynamic'`. `island.Renderer` and `server.PageRuntime` gain `PreloadHintsWithNonce`; `PreloadHints` is unchanged and carries no nonce. A page without a nonce policy renders the same markup as before, and shared-cacheable responses stay nonce-free.

### Docs and docs site

- Add 19 guide pages to the docs site under `/docs/guides/<slug>`: a "Games & simulation" section (game kit, rooms, netplay, determinism, physics and characters, team AI, replay, audio, speech, static export, game performance), terrain, crowds, the animation graph, shadows, image quality, decals and vessels under "Visual systems", and desktop packaging and signing. Each page renders from its `docs/*.md` file. Run `go generate ./examples/gosx-docs/app/docs` after you edit one of those guides.
- Add `docs/packages.md` (a generated package map with layers and stability tiers), `docs/STABILITY.md`, `docs/ci-gates.md` and `docs/README.md` (a guide index). `go run ./scripts/pkgmap` regenerates the map, and a test fails when it is stale. Make `make ci` run every hosted CI Make target.
- Restyle the docs site: a smaller type scale (`--type-base` and `--type-sm`), a denser guide navigation sent once (a CSS-only toggle on phones), and a reading width for guide pages. New tokens `--measure-prose`, `--type-label` and `--ls-eyebrow`.
- Replace the `docs/` ignore allow-list with a test that keeps specs, plans and reports out of `docs/`.

### Examples and starter

- The counter and hotswap examples require a built runtime for standalone runs; build it with `go run ./cmd/gosx build-runtime build` (#880).

- `gosx init` now teaches the strict `component Name(props: Type)` syntax in both templates, and each template includes a `README.md`. `gosx init` prints, and that README links, one path to a deployed app: `gosx build --prod`, `gosx deploy check dist`, and the deployment guide. The docs template's overview text now describes a starter docs site, and its navigation marks the current page with `aria-current="true"`.
- The `goetrope-watch` example serves its `/watch/<channel>` pages again (its page modules were never imported) and renders its layout once; `basic`, `canvasboard` and `goetrope-watch` read `PORT`.

### Tooling and CI

- `go run ./cmd/buildbootstrap --check` gives the same answer on every CPU. Brotli and zopfli choose their blocks from floating-point costs, and the Go compiler fuses a multiply and an add into one instruction on arm64 and amd64 v3 but not on amd64 v1, so one compressor version can write a sidecar a few bytes differently on each: `client/js/bootstrap.js.br` at `380ccf0a7` is 502,861 bytes from amd64 v1 and 502,858 from an Apple Mac or amd64 v3, and `--check` called the committed file stale on the Mac. The check now accepts a `.gz` or `.br` sidecar that decompresses to exactly the bundle and is at most 0.1% plus 64 bytes larger than the one this machine makes, and a build keeps such a file instead of rewriting it, so a build on another CPU no longer changes committed bytes. A sidecar that decodes to anything else, or is larger than that, is still stale.
- `browsertest.Page.Run` gives each step a deadline of its own (`Page.Step`, default `DefaultStep`, 60 s, stretched by `Slow`; on a page from `NewPage` it ends `StepMargin`, 10 s, before the page's deadline). A step that sticks, such as a click on a button that never becomes enabled, now fails at that limit, not at the end of the whole check, and names the action it was on (`Describe`: a click or wait by its selector, as `query .choice[data-call="2"]`). Every `Run` and `WaitFor` failure also describes the page (ready state, focus, frames, and what the failed query matches: count, shown, enabled, size, and what covers it) and saves a picture to `Page.Shots`, `BROWSERTEST_SHOTS` or `browsertest-failures` in the temporary folder, both on a context of their own, so they work after the page's deadline too; before, the failure snapshot ran on the cancelled context and showed nothing. `Step: -1` keeps the old single deadline. The checks with a real Chrome run with `GOSX_CHROME_BIN`.
- The Scene3D v1 corpus contract test now knows all four Node test groups (`runtime`, `scene3d`, `scene3d-b`, `other`) and rejects evidence whose file the cited job does not run (#866). `gltf-cubic-trs-morph` cited `js-tests-b`, which no longer runs `scene3d-cubic-spline.test.mjs`; it now cites `js-tests-scene3d`. A Node test path that no group runs, or an owner command with no readable `NODE_TEST_GROUP`, now fails the check.

## v0.60.0

### Breaking changes and migration

- Removed 12 packages that no repository under the maintainer's workspace imported (#800): `apptest`, `components`, `embed`, `embed/model`, `machine`, `polaradapter`, `polarui`, `semantic`, `stripeui`, `ui`, `vecdb` and `workspace`. The generated `modules/modules.go` stub, `docs/polar.md` and `docs/stripe.md` went with them. `transpile` no longer special-cases `m31labs.dev/gosx/ui` tags. Migration: delete the imports. Pin `v0.59.1` if you still need one of them.
- `game.NewRunner`, `game.EngineMount` and `Runtime.Mount` moved to the new package `game/serve` as `serve.NewRunner`, `serve.EngineMount` and `serve.Mount(runtime, target, fallback)` (#793). The `game` package now links no `hub`, `net/http`, `crypto/tls` or root `gosx` in a js/wasm build. Migration: replace `rt.Mount(target, fb)` with `serve.Mount(rt, target, fb)` and import `m31labs.dev/gosx/game/serve` in server code.
- The `sim` server types (`sim.New`, `sim.Options`, `sim.Runner` and the broadcasters) no longer build for js/wasm (#793). The hub-free contract (`Input`, `Simulation`, `CheckedRestorer`, `SortedPlayerIDs`, `EachInput`) is in the new `sim/simcore`; `sim` re-exports it. Migration: in code that also builds for the browser, import `sim/simcore`; keep `sim.New` and `sim.Runner` in server-only files (tag them `!js || !wasm`).
- Removed deprecated registrars and options (#800): the `MustRegisterHere` and `MustRegisterCaller` methods on `route.FileModuleRegistry` and `route.DirModuleRegistry`, the function `route.MustRegisterDirModuleCaller`, `server.MustRegisterImageResolver` and `App.EnablePublicScheduledStatus`. The public `/_gosx/scheduled` route can no longer be switched on by option. Migration: call the registries' `RegisterHere` and `RegisterCaller` methods, `route.RegisterDirModuleCaller`, and `server.RegisterImageResolver`; to expose task status, mount `server.ScheduledStatusHandler(s)` yourself behind your own access check. The package functions `MustRegisterFileModule*` and `MustRegisterDirModule*` (`Here`, plain) remain.
- `scene.CompileSelenaMaterial`, `CompileSelenaBundle`, `CompileSelenaPoints`, `CompileSelenaParticleRender` and `CompileSelenaPost` no longer exist in js/wasm builds unless you build with `-tags gosx_selena_compiler` (#801). `.sel` sources now compile at build time into embedded `.sel.json` artifacts (`scene/selenabuild`, run by `gosx build`), and browser code loads them with `MaterialFromSelenaArtifact`. Migration: ship artifacts, or add the tag and accept about 0.9 MB of extra WASM. CI checks the artifacts for drift.
- `gosx export` now fails when a page cannot be exported, instead of dropping it (#797). A page with actions, route parameters, a private or cookie-setting response, or a reference to a `/_gosx/` server endpoint stops the export with a message. Migration: set `{"prerender":false}` on the page, or serve it from a server. Export also now runs the `gosx build --prod` pipeline, rewrites URLs to be document-relative, marks pages `<meta name="gosx-telemetry" content="off">`, and writes a single zip with `--zip`.
- `App.Redirect` and rewrites now escape each substituted `{name}` value for the part of the URL it lands in, and refuse an expansion that leaves the site (#830). Before, an encoded separator in a request segment (`%2F`, `%5C`) could turn a local destination into `//host` and send the browser to another host. A destination the app wrote as a local path that expands to `//` or `/\` (or their `%2f`/`%5c` forms) now returns 400 with no `Location`. Behaviour change: where a captured value held an encoded slash, the redirect now carries `%2F` instead of a raw `/` (a `{name...}` wildcard still keeps its slashes). Destinations written as protocol-relative or absolute are unaffected.
- `gosx init` scaffolds keep the session cookie `Secure` flag outside development (#830). Only `GOSX_ENV=development` (or `GOSX_DEV=1` from `gosx dev`) with an `http://` `PUBLIC_URL` drops it; otherwise the app logs a warning naming `PUBLIC_URL`. Migration: set `PUBLIC_URL` to your `https://` origin in production. Existing apps keep the code they were scaffolded with; copy `allowInsecureCookies` from a fresh scaffold.
- Rooms and the scheduler contain panics (#832). A panic in room game code (`Simulation.Tick`/`Snapshot`, `Bot.Input`, `Mode.NewSim`/`Over`/`Results`) closes only that room: clients get close code 1011 (`wire.CloseInternalError`, retryable), and the panic goes to `Config.Logf` and the new `Config.OnPanic`. A panic in a scheduled task becomes that attempt's error and follows the retry policy (new `scheduled.Options.OnPanic`). A panic in `room/advance` `Ready`, `Advance` or `Result.Apply` becomes a handler error.
- `room/identity.Redeem` has failed-attempt budgets (#832): `Config.RedeemBudget` (shared, default 100 per minute) and `Config.CallerRedeemBudget` (per `RedeemOptions.Caller`, default 10 per 10 minutes). While a budget is spent, every code is refused with the new `ErrTooManyAttempts`. Unknown, expired and used-up codes all return `ErrBadInvite`; only a caller holding a valid `RedeemOptions.Token` sees `ErrInviteExpired` or `ErrInviteUsedUp`. Migration: callers that branched on the expired or used-up errors for anonymous redemption must handle `ErrBadInvite` and `ErrTooManyAttempts`, and should pass `Caller` so one client cannot spend the shared budget alone.
- `room/identity` and `room/group` (#832): `group.Registry.RemoveMember` and `Delete` free the members' identity seats in the same commit when an unbinder is set (`group.Unbinder`, `Registry.SetUnbinder`), and `Authenticate` re-checks the seat, so a removed member's token stops working.
- `room/store` (#832): a batch whose encoded size is over 64 MiB fails with `ErrBatchTooLarge`, and `Options.MaxKeyBytes` and `MaxValueBytes` are capped at 64 KiB and 32 MiB. Before, the store could write a frame that recovery would discard as a torn tail.
- Scene3D TAA, depth of field and auto exposure leave the renderer chunks and the monolith `bootstrap.js` and load from two lazy chunks, `bootstrap-feature-scene3d-postfx-webgpu.js` and `-webgl.js`, only when a scene declares them (#827). Behaviour change: a hand-written page that loads `bootstrap.js` without the `data-gosx-scene3d-postfx-<backend>-url` attribute falls back (TAA draws as FXAA, depth of field passes its input through, auto exposure stays off). Island-rendered pages advertise the attribute. An effect added later through `SetPostEffectsCommand` to a scene that started without it falls back the same way. Savings (brotli): WebGPU chunk 5,483 B, WebGL chunk 4,501 B, monolith 9,726 B.
- The node tree and HTML renderer moved to the new compiler-free package `markup`; the root `gosx` package re-exports every name, so existing code compiles (#833). One visible change: `%T` of a node now prints `markup.Node`. Migration: browser (js/wasm) code should import `markup` instead of the root package, which links the `.gsx` compiler. A pause-menu program built from `game/kitui` drops from 1,247,262 B to 633,211 B brotli (6.0 MB to 2.9 MB raw).
- Look change: the standard Scene3D BRDF is now energy-conserving (#806). Rough metals get up to about 3x brighter under image light, and the clear coat is a layered lobe instead of an additive highlight. Smooth materials barely change. Review screenshots of scenes that use rough metal or clear coat.
- Look change: directional shadows were drawing nothing for a plain `StandardMaterial` because of a flipped light view (`sceneShadowLightSpaceMatrix`); that is fixed, and each cascade now scales `ShadowBias` relative to the one-map fit (#802). A scene that raised `ShadowBias` to hide the problem may need the value lowered.
- `physics.ColliderConfig` gained `Heights`, `Columns` and `Rows` (#804), so spec digests in physics parity files changed. State digests did not.
- `m31labs.dev/selena` is pinned to the tagged release `v0.5.3` (it was a pseudo-version of the same commit). Consumers that import Selena move to `v0.5.3`.
- A hand-written page that fetched the terrain or crowd chunk from the unversioned `/gosx/bootstrap-feature-scene3d-terrain.js` or `-crowd.js` URL no longer gets that fallback (#834). The runtime reports "chunk URL was not advertised" instead. Migration: render the scene through the island renderer, which now writes both chunk URLs with a content hash and integrity, or set the chunk URL attributes yourself.
- The `scene` package now imports `m31labs.dev/gosx/assetpipe/manifest`, a small types-only package, to read LOD manifests (#796). It links nothing else from `assetpipe`. Migration: an app whose browser dependency guard forbids the whole `assetpipe` prefix must allow this one subpackage.
- GoSX now requires Selena v0.5.3 (#828), so an app that also imports Selena is moved to that version. Migration: an app that commits generated Selena output, such as binding descriptors or `.sel.json` artifacts, must regenerate it after upgrading; a test that compares the committed files with the compiler fails until it does.
- Netplay behaviour changes (#841). Migration notes: (1) `netplay.NewSession` returns an error if `StallTimeout` is below `RTTWait` (default 1 s); the handshake now has its own limit, `HandshakeTimeout` (default 30 s), where the 5 s stall timeout applied before. (2) With `AutoDelay`, a link whose measured round trip is over 500 ms (for example two 250 ms links) now gets delay 1 (`DelayFallback`) instead of a computed delay; set `RTTCap` or `DelayFallback` to change it. (3) A relay rejects input packets that run further ahead than its `PredictionWindow` + the sender's delay + `InputSlack`, so set `RelayConfig.PredictionWindow` and `MaxInputDelay` to at least the sessions' values. (4) Upgrade clients before a relay calls `Finish`: an older client reads the new End reason as `ErrRemoteEnded`. (5) `hub/client` and `netplay/client` `Options.Header` is now `hubclient.Header`, an alias of `http.Header` on native builds and of `map[string][]string` in js/wasm builds; native code compiles unchanged. (6) `webrtc.Config.OnHello`, `Server.Leave` and `Server.Rebind` are new in this release, so nothing to migrate. See the Netplay section.
- `scene.DecodeHeightmapPNG` no longer builds for js/wasm (#865). Migration: decode the PNG on the server and send the samples, or build the heightmap in the browser with `scene.HeightmapFromRaw`.

### Game runtime

- Run a game frame without allocating, and choose what a slow frame does (#793). `game.LoopConfig` and `game.Config` take `CatchUp`: `CatchUpDrop` (default, same as before) drops steps beyond `MaxSubsteps`; `CatchUpLag` keeps owed steps, runs them within `CatchUpBudget` (default 8 ms, at least one per frame), reports them as `Frame.Lag` and stores them in snapshots. `Runtime.Step` allocates nothing in steady state (`BenchmarkRuntimeStep80Nodes`: 0.53 to 0.78 ms and 507 allocations before, 145 to 202 ns and 0 after). Scene3D owns the engine frame through one callback in its animation frame. The Go WASM engine fixture shrinks from 10.3 MB to 7.6 MB raw.
- Add `game/flow` (state-stack flow controller that keeps the pause flag and input contexts in sync) and `game/actions` (named actions over keyboard, mouse and gamepad, with stacked contexts, rebinding, persistence and per-player routers) (#794). Add `game/kitui.SideSelect`, a side-select screen with device seats, a settings row, start gating and an HTML panel (#817).
- Add online rooms (#798): `room` (authoritative server with lobby, countdown, running and results phases, bots, reconnect tokens, rate limits), `room/wire` (binary protocol with fuzzed decoders), `room/mode`, and `game/netsync` (client prediction, reconciliation, clock steering, interpolation). A client that cannot reach a server plays locally. `hub` gains `DisconnectWithCode` and `CheckOrigin` with `OriginAllowlist`. See `docs/rooms.md` and `docs/netplay.md`.
- Add `room/store` (durable key-value and append-log store with a write-ahead log and snapshots) and `room/group` (persistent named groups); `room/server.Config.Store` is optional and, when unset, live rooms behave as before (#816).
- Add `game/replay`: deterministic recording with keyframes, seeking, speed control and step back (#814); `game/teamai`: deterministic team and squad AI from JSON data (#818); `game/audio/speech`: phrase-grammar commentary stitched from recorded fragments (#815); and `physics` shape casts, overlap queries, collision layers, trigger events and a kinematic capsule character controller (#807).
- Unify audio under one page mixer with five buses; Scene3D feeds the camera pose to the listener; add `game/audio.Mixer`, `SFX` and `game/audio/kernel` (WASM reactor in an AudioWorklet) (#799).
- Add `motion/animgraph`: layered animation graphs with state machines, blend spaces, IK and look-at, driven from Go, plus the opt-in `scene3d-animation-graph` renderer chunk (#810).
- Add `examples/game-stress`, page-side interpolation of clock-stamped pose frames, and `scene.DispatchTimedPoseFrame` so a Web Worker engine can drive a Scene3D mount (#821). See `docs/game-performance.md`.
- `engine/surface` builds its nodes with `markup` instead of the root package (#837), so a standard-Go js/wasm build that imports it, including `client/wasm` and `client/bridge`, no longer links the `.gsx` compiler, `net/http` or TLS. Measured: the standard-Go `client/wasm` runtime drops from 2,240,432 B to 1,765,377 B Brotli (21%), and the TinyGo engine runtime from 511,077 B to 488,114 B. The browser dependency guard now covers those packages.

### Netplay

Wire format: unchanged. Packets keep the same layout and protocol version. A relay now builds the Input packets it forwards from its own log, and an End packet carries a new reason value (`EndMatchOver`, 2). An older client treats any End as `ErrRemoteEnded`, so upgrade clients before a relay calls `Finish`.

- `netplay/client` and `hub/client` no longer link `net/http` or `crypto/tls` in js/wasm builds. `Options.Header` is the new `hubclient.Header`: an alias of `http.Header` in native builds (so existing code compiles unchanged) and of `map[string][]string` in js/wasm builds. The frame tag moved to `netplay/dgram.FrameTag` (`hubnet.FrameTag` is unchanged and equal), so the browser client no longer imports the hub server. A minimal netplay client WebAssembly build shrinks from 6,851,413 B to 4,218,724 B raw (1,915,289 B to 1,159,654 B gzip). Tests fail if the netplay client packages link `net/http`, `crypto/tls`, `gorilla/websocket` or `hub` in a js/wasm build, or if that minimal client passes 4.6 MB.
- The relay forwards packets built from its own log, starting at each receiver's last acknowledged frame, instead of the sender's bytes. A conflicting copy of a frame the relay already logged can no longer reach the other player, and a sender that never resends can no longer leave the other player behind a lost packet.
- The relay validates every Input packet and counts violations per player (`PlayerReport.Violations`, `ViolationCounts`, `FirstViolation`, `FirstViolationFrame`, `FirstViolationAt`, `ImpossibleAcks`): wrong tag or length, a start above the highest ack forwarded from the other player, frames beyond the other player's log + prediction window + the sender's delay + `InputSlack`, an ack above the frames logged, and a conflicting repeat of a logged frame. `ConflictingEntries` is attributed to the sender. New `RelayConfig` fields `PredictionWindow`, `MaxInputDelay`, `InputSlack` (defaults 8, 3, 8) must be at least the sessions' values, or the relay rejects honest packets.
- `PlayerReport` records checksum disagreements per player (`Desyncs`, `Resyncs`, `FirstDesyncFrame`). These show that a build diverged; a player with violations or `ConflictingEntries` is the suspect whatever the `Desyncs` counts say.
- `PlayerReport` reports ack facts: `AckedFrame` (highest ack from valid packets) and `ForwardedAck` (the ack sent to the other player, never above the frames logged for that player). Ack lag (`AckLag`, `MaxAckLag`, `AckLagFlagged`, `Relay.AckLagLimit()`) counts only the other player's frames forwarded at least `AckLagGrace` ago (default 1 s), so a burst of early inputs cannot flag an honest peer, and it is set above `PredictionWindow + MaxInputDelay + AckLagSlack` (defaults 8, 3, 30; `AckLagSlackNone` for 0). It appears in the report only: no event, no packet.
- `PlayerReport` reports stall and slowness facts: `LastLogAt`, `LastLogTick`, `LastPacketAt`, `LastPacketTick`, and `LogGap`, `MaxLogGap`, `SlowGaps`, `CrawlFlagged` (time a player held the match back, counted from the moment the other player's log became longer; `CrawlFlagged` after 3 gaps over `CrawlAfter`, default 1.5 s; a relay pause over 500 ms restarts the clocks; an outage on one player's link looks like that player crawling). `MatchReport.Ticks` counts `Tick` calls. They use the clock the app passes to `Tick`.
- New End reason `EndMatchOver`, `Relay.Finish()` (call it on the goroutine that calls `Tick`), `Relay.Draining()`, `Session.MatchOver()`, `Session.EndReason()` and `ErrMatchOver`. `Finish` sends four End packets at once, then 20 repeats at least 100 ms apart by relay time (`EndRepeats`, `EndRepeatEvery`): keep calling `Tick` until `Draining()` is false. A session that gets `EndMatchOver` ends with `ErrMatchOver` (a normal end); other reasons still give `ErrRemoteEnded`.
- `Session` drops remote inputs further ahead than its window + delay + 4 frames (`Stats().FutureInputs`) and ignores acks for frames it has not produced (`Stats().ImpossibleAcks`). New `Config.HandshakeTimeout` (default 30 s, at least `StallTimeout`) replaces the stall timeout for the handshake: before, a peer whose scene loaded more than 5 s late ended the session. A round-trip sample that echoes a timestamp from before the session's first packet is ignored (`Stats().StaleEchoes`). With `AutoDelay`, the delay now comes from the minimum of `RTTSamples` (default 4) samples, samples above `RTTCap` (default 500 ms) are ignored and counted (`Stats().RTTIgnored`), and if no believable sample arrives within `RTTWait` (default 1 s) of the peer's first packet the session uses `DelayFallback` (default 1, `Stats().DelayFallbacks`). Before, a peer that never echoed kept an auto-delay session in the handshake, and a peer that subtracted time from its echoes forced the maximum delay. A peer that inflates every echo by less than the cap can still raise your delay.
- A packet that declares an input delay above `MaxInputDelay` is clamped and counted (`ViolationBadDelay`); a delay that changes after the first input is ignored and counted (`ViolationDelayChange`). Ack lag keeps being measured from the stored ack when a packet's ack is distrusted. The stale-echo check applies only in a session's first minute, so the round-trip estimate no longer freezes after 35.8 minutes. The violation facts assume an authenticated transport (DTLS or TLS).
- Behaviour changes to check: the handshake limit is now 30 s (`HandshakeTimeout`) where the stall timeout, 5 s, applied before; with `AutoDelay`, a link whose round trip is over 500 ms (two 250 ms links) now gets delay 1 (`DelayFallback`) instead of a delay computed from the sample; `NewSession` returns an error if `StallTimeout` is below `RTTWait` (1 s).
- `netplay/client.Conn` sends its hello again after every hub reconnect.
- `netplay/webrtc`: `Server.ClientBySession`, `Server.SessionOf`, `Config.OnHello` and `Server.Rebind(oldID, newID)` and `Server.Leave(oldID)`. `Config.OnHello` is `func(clientID, session, previousClientID string)`. `Rebind` moves a seat's `Link`, data channel and WebSocket path to the client that reconnected. It refuses unless the old client was reported gone with `Leave` (`ErrClientLive`), both announced the same session, the session is not the default label `"netplay"` (`ErrDefaultSession`) and the new client has no `Link` yet (`ErrSeatTaken`). Session names are labels: use an unguessable seat token from your matchmaker, or check the client's identity before `Rebind`. Call `Leave` from the hub leave handler and `Remove` only when the reconnect grace ends. A reconnect is never refused at the 4,096-session cap.
- The nested module `netplay/webrtc` requires `m31labs.dev/gosx v0.60.0` (was v0.25.2). After the core tag, tag the same commit `netplay/webrtc/v0.60.0`; see `docs/netplay.md`.

### Scene3D and Selena

- Selena materials receive full scene lighting (lights, fog, camera forward, two shadow slots with cascades) on both backends through a lazy chunk (`bootstrap-feature-scene3d-selena-lighting.js`, 1,650 B brotli) that loads only when a material reads those inputs (#801).
- A Selena material can return a typed `Surface` record that the standard PBR fragment shades (#806), and a host can stream texel data into a Selena texture with `scene.TextureWriter` (js/wasm) and the `gosx:data:<key>` texture binding (#822).
- WebGPU gets cascaded shadow maps, TAA with motion vectors, auto exposure (`Environment.AutoExposure`), a shared depth-of-field gather and soft particles; both backends get graphics-reset recovery and one adaptive-quality cadence model (#802).
- Add projected decals (`scene.Decals`, `ProjectedDecal`, `DecalPool`) and depth-driven motion blur, in the on-demand `scene3d-depthfx` chunk (#809). Add heightmap terrain with continuous LOD, seeded vegetation scatter, a shared wind field, ocean shorelines and a physics heightfield collider (#804). Add GPU-animated stadium and arena crowds with a `CrowdDirector` (#823). Read occlusion and emissive maps from `TEXCOORD_1` (#812).
- Add opt-in shader warm-up (`Props.ShaderWarmup`) and runtime text atlases (`Props.TextAtlases`) as separate chunks, and fix a WebGPU bug that drew one triangle per quad for world-baked indexed meshes (#811).
- Move GPU timing stamps off the ocean graph's compute passes so Metal no longer loses the WebGPU device (#805).
- Add `gosx assets build` (Blender export to optimized GLBs, LOD chain, KTX2 textures and a manifest), `scene.ModelLODGroup`, glTF `KHR_lights_punctual` import, dominant UV-set selection, and rigs up to 256 joints on WebGL2 (#796).
- A Scene3D base chunk that fails to load no longer leaves every island on the page unhydrated (#834). The runtime's wait now ends on the script's `error` event, on a chunk that loads without signalling readiness, and after `__gosx_runtime_ready_timeout_ms` (default 10 s). Islands still hydrate, `gosx:ready` still fires, and each failed feature chunk is reported by name through the runtime's issue list and a `gosx:error` event.
- Terrain and crowd chunks are advertised with hashed URLs (#834), so scenes that use `Terrain`, `Scatter`, `Wind` or `Environment.Crowds` load under a base path and inside `gosx export` bundles. Before, both chunks were fetched from a hard-coded root URL that a static export did not ship.
- After a lost WebGPU device, the render watchdog waits up to 3 s for the WebGPU re-probe before it falls back to WebGL (#834). A recoverable loss no longer downloads the WebGL renderer chunk and swaps the canvas twice. A device with no WebGPU is unaffected.
- `scene` no longer links `image`, `image/color` and `image/png` into js/wasm builds (#865). In those builds the shoreline bake writes an uncompressed PNG (262,618 bytes as a data URL at resolution 256); native output is byte-for-byte unchanged.

### Tooling and CI

- `gosx export` builds a server-less static bundle or a single zip (#797); see the breaking-changes list for the new failure behaviour. Pages that need no WASM no longer stage the full runtime.
- `gosx perf --budget` measures each route's load timings three times and gates `lcp`, `tbt`, `ttfb`, `dcl`, `fully_loaded` and `hydration_total` on the median; `--timing-samples` sets the count (1 means a single sample). Bytes, requests, coverage, counters and frame stats stay single-sample. The perf report JSON gains `timingSamples`. `gosx dev` logs each start-up stage with its duration. Browser tests fail instead of skipping when Chrome is missing and `GOSX_REQUIRE_CHROME` is set (#831).
- Add the consumer corpus runner (`scripts/corpus/run.sh`, `.github/workflows/corpus.yml`) as a release gate, and `AGENTS.md` (#795).
- Recognize an empty `.git` placeholder above a linked worktree in the installer build guard (#792).
- Split the Scene3D renderer test lane in two (`js-tests-scene3d` and `js-tests-scene3d-b`) so each finishes under 10 minutes, and speed up a production-build test in `cmd/gosx` by stubbing the prebuilt runtime (#826).
- Make the CI toolchain downloads retry with exponential backoff for up to 600 s (#820), and run every `game/...` package under js/wasm tests (#813).
- Merged by the jam trains: #803, #808, #819, #824 and #825 (they carry the pull requests listed above).
- The perf budget keeps `network_kb` strict when the renderer recovered during the measurement (#836): the page is judged on its bytes minus the fallback WebGL renderer chunk, when that chunk was fetched. A collection timeout is reported as inconclusive only when the page drew under 10% of its target frames; a timeout with a healthy frame rate still fails.
- The hosted `wasm-tests` job no longer builds the TinyGo runtimes twice, and its time limit is 30 minutes (#836, #838).

## v0.59.1

- Fix downloadable release binaries incorrectly rejecting projects pinned to
  the matching GoSX version. Release builds now record their intended tag and
  verify both matching and mismatched project pins before publication.

- Island subtree reuse now works on composite signal values. Before, any watched array or object counted as changed on every
  reconcile, so a write to a signal such as `$ui.dock` that changed only a field no template reads re-evaluated and diffed the
  whole island. Now (1) a composite compares by a 128-bit digest of its content, which still sees `OpFieldSet`/`OpIndexSet`
  edits made in place; (2) a read of the form `signal.field.field` watches only the part it names, and a program that reads
  more than 64 distinct paths merges deep paths into their ancestors instead of losing reuse; (3) the loop variables a
  `forEach` binds no longer count as inputs of the elements around the loop; (4) a `forEach` that is reached once, outside
  any other loop, with a pure body, copies single rows whose item, key and index are unchanged out of the previous tree, and
  the diff skips a row copied into the index it already held. `go test ./client/vm -bench CompositeWrite` (200-row list, 4
  nodes per row; host load about 30): a write that changes only an unread field takes 0.10 ms instead of 0.65 ms, one changed
  row 0.34 ms instead of 0.67 ms, a heading-only write 0.13 ms instead of 0.65 ms. Rendered output and patches are unchanged;
  tests compare each step with a full evaluation, in lockstep with an island that has every optimisation off, including a new
  fuzz target. A scalar float input that changes between 0 and -0 is now a change (the comparison used `==`, and the two
  render differently); an index marked typed-map and a field name that contains U+001F no longer produce a field path. An input that is absent on both sides (the lowerer reads the Go
  identifier `nil` as a prop no island sets) now counts as unchanged; it used to make every element that compares with nil
  dirty on every walk, which kept the whole Bon Voyage dock from being copied. The content digest allocates nothing per field and hashes strings eight bytes at a time. The reuse code is now unreachable by construction in TinyGo builds, which
  never ran it (`tinygoDefensiveReconcile`), so the production core runtime is 698,608 bytes instead of 709,386.
## v0.59.0

- Resolve island map prop types from locally available imported Go packages,
  including aliases. Production file routes reuse verified compiled island
  programs without requiring the Go toolchain or dependency source. Custom
  JSON or text encoders for indexed maps remain unsupported and fail clearly.
- Bind published browser runtime manifests to their compiler ABI so that
  incompatible prebuilt runtimes are rejected before build output is replaced.
- Check pinned README CLI installation commands against the release version.

- Island rendering checks each authored attribute's name once, when `NewVM` or `SwapProgram` loads the program, instead of
  on every render. Validity, the `on` prefix and the URL-attribute test were recomputed per attribute per render. For an
  element with six attributes `resolveElementAttrs` takes about 0.93 us instead of 1.5 us (`go test ./client/vm -bench
  ResolveElementAttrs`; host load was high, so read the ratio, not the figures). Rendered output is unchanged.
  `htmlattr.IsURLAttr` is new.
- The patch mailbox decoder (`client/runtime/wasm/mailbox.ts`) now builds one `TextDecoder` and reuses it for every
  string, where it built one per string. A batch of 1,000 patches (4,001 strings) decodes in 0.95 ms instead of 1.55 ms
  in Node (median of three runs). Output is unchanged. `bootstrap.js` and `bootstrap-runtime.js` grow by 18 raw bytes.
- Update the generated ocean kernels to Elio v0.6.0. Its `ocean_probe` kernel,
  which GoSX's floated vessels (`vessel.Sea` on a spectral ocean) read on WebGPU,
  samples the displacement textures at the texel centres (`frac(u)*n - 0.5`, wrapped
  lower index) like the hardware sampler; it was half a texel off, up to 1 to 2 m in
  height. Measured on an RTX 5070 Ti against a CPU evaluation of the drawn
  textures at 35 points, the kernel's height error is 0.001 m on a static sea. Fixes #781.
- Read the renderer's sea heights back from the GPU at points a host chooses.
  `OceanWaterReader.SetProbe(points)` takes up to 64 world (x, z) points,
  `ReadProbe(&reading)` returns, per point, the height of the displaced sea
  (ocean level included) and the normal's x and z (`scene.OceanProbeReading`),
  tagged with the `Seq` and `Generation` of the water frame they were drawn in
  and the number of the `SetProbe` call they answer, and `Close()` stops it. It
  is for an external-pose host whose ship motion must follow the sea the player
  sees: `OceanQuery.SampleWater` sums only the 24 strongest swell waves. WebGPU
  runs a compute pass and WebGL2 draws the points into a float target read
  through a pixel buffer behind a fence; both sample the displacement and slope
  textures the ocean shader samples, over all cascades and with choppiness. The
  Gerstner sea (no spectrum, or a graph that is not running) is answered by the
  CPU query that mirrors the shader, for the tier the frame draws. The reading
  is the level-zero, camera-independent field, not the mip-sampled mesh: the
  difference is about 1 cm RMS at 20 m from the camera, 8 to 9 cm at 160 m and
  11 to 12 cm at 215 m. Shoaling, shore run-up and a ship wake's height are not
  in it. A page that cannot read the sea back sets `Unavailable`; nothing is
  built, drawn or read until a host asks. The host probe has its own WebGPU pass for the normals: the graph's
  `ocean_probe` kernel now returns matching heights (Elio v0.6.0, below) but a normal
  that is a 0.5 m central difference of height, up to 0.2 in a component away from
  the slope-texture normal the shader draws. `ReadProbe` does not allocate in Go; presentation
  only. See `docs/scene3d-ocean-query.md`.
- Draw a night sky and a moonlit sea. `Sky.Night` (a `*scene.SkyNight`, physical
  sky only) adds a seeded star field and a moon disc with phase to the sky
  pass on WebGL2 and WebGPU, and when the sun is below the horizon the ocean
  takes the moon as its key light: a glint path and crest scatter scaled by
  the lit fraction, the moon's height and `Clouds.Coverage`. Fields are
  `StarDensity`, `StarBrightness`, `StarSeed`, `MoonDirection`, `MoonPhase`
  (0 new, 0.5 full), `MoonRadius` and `MoonIntensity`; `MoonIllumination()`
  returns the lit fraction. The stars use an integer hash, so one seed draws
  one sky on every backend. A scene without `Night` keeps its wire and its
  pixels. The new browser test `e2e/scene3d_night_sky_e2e_test.go` renders a
  full moon, a half moon, a new moon and an overcast night and checks the
  stars, the disc and the path on the water. Size cost against main before the water frame (raw / gzip / Brotli bytes): the shared Scene3D chunk +2,308 / +1,073 / +746, the WebGL chunk +2,274 / +1,081 / +710, the WebGPU chunk +2,499 / +1,096 / +866, and the `bootstrap.js` monolith +7,615 / +3,199 / +2,277. The ocean shaders gain one highlight-cap read (`u_ocean[33].w`); the moon reaches the sea through the same key-light uniforms the sun used. Measured on an RTX 5070 Ti at 1440x900, the renderer's GPU timer
  reads a median of 0.125 ms for a night scene without `Night` and 0.134 ms
  with a full moon on WebGL2, and 0.151 ms and 0.166 ms on WebGPU.

- Tell a host that drives a vessel's pose itself where the drawn water is.
  `engine/wasm` `Scene3D.OceanWater()` returns a reader, and `Read()` gives a
  `scene.OceanWaterFrame`: the water's drift offset `X`/`Z` and wave `Time` the
  renderer used for its last submitted frame, whether the sea was spectral or
  the Gerstner fallback, the rates to carry it forward (`Advance`), a drawn-frame
  count `Seq`, a `Generation` that changes when the graph is rebuilt, and the
  page's Unix time in milliseconds. The values are the FFT graph's own on
  WebGPU and WebGL2. The frame gives the phase and drift of the drawn sea;
  `OceanQuery.SampleWater` samples in that frame but sums only the strongest
  24 swell waves, so against the full spectrum its heave over a hull-sized
  footprint is off by 57% (storm) to 93% (calm) of the signal and its point
  slope by 97% to 99%. A GPU readback of the drawn heights is the next step.
  A reading is 1 frame old when the next render draws the pose it sizes. `Read`
  does not allocate in Go; an engine worker receives each frame by message,
  which allocates in the browser. The reading is for drawing only and never
  feeds a simulation. See `docs/scene3d-ocean-query.md`.
  The spectral ocean's wave time and drift offset now follow the scene clock
  across frames the renderer did not draw, instead of losing the part of the
  gap beyond 0.25 s (WebGL2 startup).
  Size: the Scene3D core chunk grows 497 raw / 212 gzip / 151 Brotli bytes,
  the command chunk 258 / 82 / 111, the monolith 502 / 201 / 182, the
  engine-worker host 676 / 223 / 212 and the lazy ocean-fft chunk 464 / 99 /
  137. The size budgets and renderer architecture limits move to the measured
  minima. The generated bundles and perf-loader fixtures are regenerated.

## v0.58.0

- Draw the spectral ocean in the browser. A scene whose `Ocean` carries a
  `Spectrum` now renders an FFT sea instead of the default six-wave sea, on
  WebGPU and on WebGL2, and it reads the spectrum, swell waves, graph
  parameters, presentation and wake that the Go `scene` package already
  normalizes. The renderer lives in a new lazy chunk,
  `bootstrap-feature-scene3d-ocean-fft.js` (262,099 bytes raw, 37,800 gzip,
  31,969 Brotli), which a page loads only when its ocean has a spectrum, so
  other Scene3D pages do not fetch it. The chunk holds the ocean kernels that
  `elio emit ts --set ocean` generates (Elio v0.5.0, regenerate them with
  `scripts/generate-elio-ocean.sh <elio-dir>`) and a generic Elio graph runner
  with a WebGPU compute path and a WebGL2 gather path. If a pass cannot build
  or the GPU rejects it, the renderer falls back to the Gerstner sea and says
  why. A vessel's buoyancy reads the same spectral sea, so a hull and the
  water it floats on agree. A vessel with `Ocean.Wake` set leaves a ship wake:
  a bow wave, a wake height field and wake foam, driven by the hull's pose each
  frame, with throttled passes, diagnostics and an opt-in debug view
  (`OceanWake.Debug`). The runtime asset manifest gains
  `BootstrapFeatureScene3DOceanFFT`, `RuntimePaths.BootstrapFeatureScene3DOceanFFT`
  and `island.Renderer.SetBootstrapFeatureScene3DOceanFFTPath`. The extra code
  in the shared Scene3D chunks (the scene normalizer, the lazy-load hooks, the
  ocean pass hand-offs and the vessel sampler) adds 1,165 gzip and 1,248
  Brotli bytes to a page that has loaded both renderer backends, and less than
  800 bytes of either to a single-backend page. This replaces draft #737.
  The generated bootstrap bundles and the perf-loader fixtures now include the
  new chunk.
  The Scene3D size budgets and the renderer architecture limits move to the
  measured sizes of this change, each with a dated reason.
  The docs wire budgets rise to the hosted measurements of this change: the
  startup JavaScript limit by 266 bytes and the on-demand JavaScript limit by
  982 bytes, on three docs routes. The water route's network limit rises from
  1863 to 1865 KiB.

- Hand a signal batch from a worker or native engine to the WASM runtime once,
  and without a goroutine on TinyGo. The page used to parse every batch with
  `JSON.parse` and hand the same text to the runtime, which decoded it again,
  encoded each changed signal with `json.Marshal`, and sent that text back for
  the page to parse a third time. Now, when the runtime announces
  `__gosx_set_input_batch.batchDelivery` and the page's
  `__gosx_notify_shared_signal` has a `batch` method, the page sends the text to
  the runtime as it is. The runtime decodes it in one pass, writes each changed
  signal with an encoder that produces the bytes `json.Marshal` produced, and
  tells the page about the whole batch in one call. The page keeps each signal
  as that text and parses it only when page code reads the value, so a
  `subscribeSignalJSON` reader, such as a Go engine, costs the page no
  `JSON.parse`.

  TinyGo runtimes also export `gosx_batch_reserve`, `gosx_batch_apply`,
  `gosx_batch_error` and `gosx_batch_error_length`. The loaders hang a runtime's
  exports on `__gosx_set_input_batch.exports`, and the engine context then
  writes the batch into the runtime's memory and applies it with one export
  call. A call through `__gosx_set_input_batch` makes TinyGo start a goroutine
  for the batch, with a stack that is a block of the garbage-collected heap; the
  exports run on the system stack, the one the call already has. Before this
  change the heap of the shipping runtimes doubled while batches arrived, to
  144 MiB and more, and a collection of such a heap froze the page for 0.1 to
  16 seconds. Measured in Node 26 on a shared x86 host, with batches recorded
  from Bon Voyage's live ship, 2,000 batches after 200 warm-up batches, the
  median of three interleaved runs of
  `client/js/signal-batch.bench.mjs --soak --compare`, origin/main then this
  change:

  | runtime | batch | mean ms | p99 ms | max ms | WASM memory MiB |
  |---|---|---|---|---|---|
  | core | 2.2 KB | 0.76 -> 0.09 | 0.6 -> 0.5 | 484 -> 0.6 | 768 -> 2 |
  | core | 7.3 KB | 1.32 -> 0.15 | 0.8 -> 0.5 | 872 -> 0.7 | 1536 -> 2 |
  | core | 32.8 KB | 46.55 -> 0.98 | 150.0 -> 2.2 | 404 -> 2.6 | 192 -> 6 |
  | engine | 2.2 KB | 0.73 -> 0.10 | 0.5 -> 0.7 | 468 -> 0.8 | 768 -> 2 |
  | engine | 7.3 KB | 1.21 -> 0.20 | 0.7 -> 0.7 | 786 -> 0.9 | 1536 -> 2 |
  | engine | 32.8 KB | 27.93 -> 1.02 | 117.6 -> 6.1 | 182 -> 8.2 | 192 -> 24 |
  | full | 2.2 KB | 0.94 -> 0.07 | 0.5 -> 0.7 | 684 -> 0.8 | 1152 -> 2 |
  | full | 7.3 KB | 0.97 -> 0.16 | 0.7 -> 0.8 | 578 -> 0.9 | 1152 -> 2 |
  | full | 32.8 KB | 21.93 -> 1.10 | 96.9 -> 8.6 | 103 -> 9.5 | 144 -> 36 |

  The text a `subscribeSignalJSON` reader receives is unchanged, with these
  exceptions. A change that a later write replaced is not announced: when a
  subscriber the batch wakes writes another signal of the same batch, or sends a
  batch of its own, subscribers end on the stored value, where they could end on
  the batch's older text. A sender that spells a signal `$scene.event.x` is told
  the value under that spelling as well as under `$surface.event.x`; a
  changed-only batch that repeats the value says it only when the page's copy
  under the legacy spelling may be out of date, so the subscribers of that
  spelling do not wake at the rate of the stream. A
  changed-only batch no longer repairs a value that only the page holds (one set
  with `__gosx_notify_shared_signal`): the runtime decides what changed, so send
  a different value, or write through the runtime, to replace it. A malformed
  batch is refused by the runtime, so `ctx.setSignalsJSON` throws an `Error`
  with the runtime's text (`error: decode shared signal batch: unexpected EOF`)
  where it threw a `SyntaxError`, and a worker that relays `error.message` sends
  that text. The runtime refuses a blank signal name in a batch, as the page
  did, and both sides call a name blank when `String.prototype.trim` empties it.
  `vm.AppendJSON` and `vm.AppendJSONString` are new.

  A page and a runtime from different builds still work together: the page
  decodes the batch itself unless the runtime announces batch delivery and the
  page has the `batch` method, and it calls the function unless the loader
  published exports with `gosx_batch_apply`. The core runtime grows by 14.9 KB
  as TinyGo builds it, to 690 KiB, inside the 700 KiB budget that CI checks on
  that build, and by 14.0 KB after wasm-opt, to 652 KiB (4.6 KB of Brotli). The
  full runtime shrinks despite this code, by 100 KB after wasm-opt and 30.6 KB
  of Brotli, because of the change in the next entry. The monolith bootstrap
  grows by 2.8 KB; the JavaScript size budgets move by the measured amounts.
  The wire budget (`perf/budgets/wire.json`) rises by at most 648 B per route,
  all in JavaScript, to the values that hosted run 41236852240 measured: three
  docs routes by 648 B, `/docs/islands/` by 71 B and the scaffold counter page
  by 69 to 226 B. WebAssembly wire bytes do not rise. The water route's CI
  transfer limit (`network_kb` in `perf/budgets/default.json`) rises from 1860
  to 1863 KiB, with the owner's approval: hosted run 41237471018 measured 1862.37
  KiB, because the dev server loads the core runtime, which grows by 4.6 KB of
  Brotli, while the production full runtime shrinks by 30 KB.

- Keep `regexp` out of the browser runtimes that never match a pattern. The
  validators in package `ir` and the server's text estimator compiled their
  regular expressions with a package-level `regexp.MustCompile`. That call runs
  at start-up, so the linker could not drop `regexp`, `regexp/syntax` and the
  Unicode tables they reach, although no browser code matches those patterns.
  They now use `internal/lazyre`, which compiles on first use and panics on a
  malformed pattern, as `MustCompile` did. The full runtime shrinks by 30.6 KB
  of Brotli (663,386 to 632,758 bytes, Go 1.26.10, TinyGo 0.41.1, Binaryen 108)
  and the engine runtime by 33.8 KB. A test fails if a package that a runtime
  links compiles a regexp at start-up.

  The exports apply the whole batch on the system stack, the decoding of its
  JSON and the render of every island it wakes, so the build now sizes that
  stack like a goroutine stack. `gosx build` and `gosx build-runtime` link
  TinyGo runtimes with `-ldflags=-extldflags=-zstack-size=262144` (256 KiB).
  `-stack-size` sizes goroutine stacks only, and the linker's default for the
  system stack is 64 KiB. At 64 KiB, a batch that re-rendered an island about
  30 levels deep, or carried a JSON value about 105 levels deep, overflowed the
  stack, and every later call into the runtime failed with "memory access out of
  bounds" until the page was reloaded; the call through
  `__gosx_set_input_batch`, on a goroutine stack, took both. At 256 KiB the
  exports take an island 128 levels deep and a JSON value 410 levels deep in
  every published runtime, within one level of what the call takes. The
  runtime's initial memory grows by 192 KiB (three pages to six). A runtime
  that has the direct batch entry but was linked with the default system stack
  fails on such a batch; build with `gosx build-runtime`, or pass the flag.
  `make wasm-heap-gate` sends each published runtime batches that re-render an
  island 32 and 100 levels deep and batches that carry a JSON value 128 and 256
  levels deep (`client/js/signal-batch-depth.mjs`).

- Clear the part of a goroutine's stack that a call from JavaScript used, when
  the call ends, in the TinyGo runtimes. TinyGo's collector scans memory
  conservatively, and words in the runtime's static data that read as heap
  addresses keep dead 256 KiB goroutine stacks alive; the frames those stacks
  left behind kept everything the call had touched, so the heap grew with every
  call. A stack that is cleared holds only itself. In a soak of 2,000 32.8 KB
  batches through `__gosx_set_input_batch`, the worst stall fell from 9 to 13
  seconds to 0.2 second, and the memory from 2.3 or 3 GiB to 144 MiB, in the
  full and engine runtimes; with 7.3 KB batches the worst stall fell from 1.1
  seconds (engine) and 1.5 seconds (full) to 68 and 110 ms, and the memory from
  768 and 1,152 MiB to 144 and 360 MiB. Every function the runtime hands to
  JavaScript now comes from `funcOf`, and `TestRuntimeFunctionsComeFromFuncOf`
  fails if one does not. The stack size stays 256 KiB: resolving a nested island
  uses about 2 KiB of stack per level in the TinyGo runtime, so 256 KiB holds
  about 130 levels and a smaller stack would hold fewer. The system stack that
  the direct batch entry runs on is linked at 256 KiB too (see above).

- Add `client/js/signal-batch.bench.mjs` and `make wasm-heap-gate`. The bench
  sends signal batches through the page's signal code to a real GoSX runtime in
  Node, and reports mean, p50, p95, p99, max and the WASM memory at the start,
  middle and end of a run. `--compare` runs two builds in interleaved processes
  and fails when the new build's mean or max is worse, or its memory keeps
  growing; `--soak --gate` fails a run whose memory grows in its second half.
  The gate runs three synthetic payloads (2, 8 and 30 KB) against every
  published production runtime in CI after the size budgets, and fails if a
  runtime stops exporting the direct batch entry or cannot take a batch that
  re-renders a deep island or carries deeply nested JSON.

- Let authors choose which meshes the ocean's planar reflection draws. Add
  `Mesh.PlanarReflection` and `Model.PlanarReflection` (a `*bool`): every mesh
  is drawn unless its author sets the field to `scene.Bool(false)`. Where a mesh
  stands never decides, so an elevated bridge deck reflects beside its pier.
  Set false on geometry that stands in for the sky, such as a moon, a sun disc
  or a dome: its mirror image lands in the near water as a hard-edged shape that
  no wave breaks up, and the sky already supplies the glint. The mesh stays in
  the main view, in shadows and in screen-space reflections. WebGL2 and WebGPU
  read the same flag, and imported and crowd batches keep meshes with different
  values apart. A scene that never sets the field serializes as before.
  `DiffScene` with `PatchObjectState` changes the flag as a compact state patch
  that does not resend geometry, and a reset to the default is an explicit true.

- Stop `jsutil.AwaitPromise`, `jsutil.AwaitPromiseContext`,
  `jsutil.DocumentContext` and `browser.Fetch` from running Go code inside a
  call from Go into JavaScript. A wait with a cancellable context built its
  cancellation promise with a Go executor, which JavaScript runs inside
  `new Promise`, so every such wait (`browser.Fetch`, `Context.Navigate`,
  `Scene3D` calls, audio waits) nested one entry into Go.

  A nested entry can stop the program, whether one goroutine or many make it.
  Go's js/wasm runtime keeps the calls from JavaScript into Go that are in
  progress on one stack (`runtime/lock_js.go`), and each call allocates its
  record before it pushes it. If the first garbage collection of the process
  pauses a call in that allocation, a nested entry that a goroutine makes
  meanwhile goes onto the stack first, and the paused call goes on top of it,
  against the order of the calls on the JavaScript stack. The runtime then
  resumes the wrong goroutine and the program stops, usually with
  `fatal error: traceback did not unwind completely`. The paused call can be a
  timer, an event or a promise callback, so keeping nested calls on one
  goroutine does not prevent the failure. In test programs in which one
  goroutine made every nested entry, 14 to 19 of 256 runs stopped with
  `new Promise(js.FuncOf(...))` and 31 to 46 of 256 with `dispatchEvent` on a Go
  listener (go1.26.0 and go1.26.10, Node 26, 20 µs sleeps between calls); the
  same programs with a native executor or listener stopped in none.

  The waits now use a native cancellation promise (the new
  `jsutil.NewPromiseWithResolvers`) and Go handlers that only signal a channel
  from a microtask, and cancellation still aborts the request. `AwaitPromise`
  also accepts a thenable that calls its handlers inside `then`, which used to
  panic or nest. `DocumentContext` listened for the document's navigation abort
  with a Go function, which the browser runs inside the call that starts a
  navigation (`location.assign`, a form submission); it now listens with a
  native function and cancels its context from a goroutine, a few microtasks
  after the abort instead of inside it. It also reads the signal once more after
  it adds its listener, so an abort that lands in between cancels the context,
  and its documentation says that a request Go starts right after Go starts a
  navigation is not refused until the program next returns to JavaScript.
  `jsutil.Describe` no longer panics on a rejection that is not an `Error` (a
  number, a Symbol, a BigInt, a revoked Proxy, or an object whose `message`
  getter throws); the Scene3D frame rejection handlers called it inside a Go
  callback, where a panic stopped the program. `__gosx_pick_engine` builds its
  Promise the same way, which also stops it from keeping one `js.Func` per
  call.

  Go listeners and subscribers no longer run inside the calls that start them.
  `Element.Dispatch`, `Focus`, `Blur` and `Click`, `Element.CheckValidity` and
  `ReportValidity` (they fire `invalid`), `Element.Remove`, `SetText` and
  `ReplaceMarkup` (in Chrome, they fire `blur` and `focusout` when they remove
  the node that has focus or an ancestor of it; Firefox and WebKit fire
  neither), `browser.DispatchResize`, `browser.DispatchError`,
  `browser.Navigate` (to a fragment of the current page it fires `popstate`; to
  another document it fires `beforeunload` in Chrome and Firefox) and
  `browser.Reload` (it fires `beforeunload` in Chrome and Firefox),
  `Context.Emit`, `Context.Navigate` (the page's `navigate` dispatches
  `gosx:navigation:state` before it first waits), `Context.SetSignal`,
  `SetSignals` and `SetChangedSignals`, the main-thread batches of a `View`, the
  replay in `SubscribeSignal` (and so `ServeCalls`), and the netplay link's
  `Open` and `Signal` made the browser run Go listeners, signal subscribers or
  state callbacks inside the call from Go into JavaScript.
  Those Go functions are now `jsutil.Callback`s, and these calls go through the
  new `jsutil.Call`: while the JavaScript call runs, a callback only records the
  call, and Go runs the recorded calls in order after the JavaScript call has
  returned and before the Go function returns. Your own listener or subscriber
  can use `jsutil.NewCallback` and `jsutil.Call` the same way. A function made
  with `js.FuncOf` is not deferred and still nests.

  Behavior change: a Go listener of a dispatch that Go starts runs after the
  browser has delivered the event to every listener, so `PreventDefault`,
  `StopPropagation` and `StopImmediatePropagation` no longer change that
  dispatch, and a Go listener cannot cancel the click that `Click` performs.
  The same holds for every event that the browser or page code raises while Go
  is inside one of these calls, so a Go listener cannot cancel its default
  action: `Click` on a submit button submits its form, whatever a Go `submit`
  listener does, and so does a `requestSubmit` that a page script makes in
  reaction to `SetSignal` or `Emit`. `ReportValidity` reports the problem to the
  user whatever a Go `invalid` listener does, and a GoSX page starts the soft
  navigation that `browser.Navigate` to a fragment triggers whatever a Go
  `gosx:popstate` listener does. For the same reason a Go `beforeunload`
  listener cannot stop a navigation that `browser.Navigate` starts to another
  document, or a `browser.Reload`, in Chrome and Firefox; it can still stop one
  that the user starts. To let Go code decide whether a form submits, whether
  the report appears or whether the page navigates, call that code directly
  instead of making the call (run an unsaved-changes check before `Navigate` or
  `Reload`). `Event.CurrentTarget` still names the
  listener's element. When the target is inside a shadow tree, `Event.Target` and
  `Event.RelatedTarget` may not name what they named during the dispatch. The
  browser clears both when the event's path ended inside a shadow tree (it never
  reached the document), which is the case for an event that is not composed
  (every event that `Element.Dispatch` creates) and for a focus change between
  two elements of the same shadow tree, also between a shadow tree and one
  nested in it, and a cleared one is an invalid `Element`. Otherwise it leaves them as seen
  from the document: `Target` names the outermost shadow host, and
  `RelatedTarget` names the related element, or its outermost shadow host if it
  is inside a shadow tree. A Go `blur` or `focusout` listener that a removal
  triggers runs after the removal, so it sees an element that is out of the
  document, with its state intact (only Chrome fires these events on a
  removal). `Element.Append`, `InsertBefore`, `AppendMarkup`, `SetHidden` and
  `SetAttr` with the name `hidden` can still run a Go listener inside the call when
  they move or hide the focused element or insert an iframe; call `Blur` on the
  focused element first. An event that the page raises still reaches
  a Go listener inside the browser's own dispatch. On the main thread, a Go
  subscriber of a shared signal that Go writes runs after the page's other
  subscribers of that write, and sees the whole batch; in a worker, a write goes
  to the page as a message, and Go subscribers run later, when the page sends the
  value back.

  Three results change. `AwaitPromise` on a value that is not a thenable now
  returns that value, where it used to panic. `jsutil.Describe` returns
  `String(v)` for an `Error` with an empty message (`TypeError`, where it
  returned an empty string), and `<unprintable value>` when the conversion
  fails, where it panicked. `Element.SetText` and `ReplaceMarkup` panic with the
  JavaScript error when the browser refuses the write (for example `innerHTML`
  under a Trusted Types policy), where the exception used to escape through the
  Go runtime and end the program.

  Runtime size: the production full runtime (`gosx-runtime.wasm`) grows by 603
  bytes raw and 1,061 bytes with Brotli, and the engine runtime by 603 raw and
  722 with Brotli. The core, islands and collab runtimes do not change. The docs
  wire budgets for `/`, `/demos/scene3d/` and `/demos/water` rise to the hosted
  measurement (eight limits, 1,039 to 1,061 B each); the owner accepted the raise
  on 31 October 2026. The `/demos/water` CI network limit rises from 1858 to 1860
  KiB for the same growth (hosted measurement 1859.66 KiB).

- Keep Scene3D tone mapping and antialiasing when adaptive quality suppresses
  post effects. Under sustained load the controller sheds every post effect as
  its last step. It now keeps the tone-mapping effect, so a physical or other
  HDR sky is still mapped to the display instead of clipping to white, and it
  keeps FXAA (a denied TAA becomes FXAA). A chain draws into a single-sample
  target, so on WebGL2 a canvas that was antialiased without post effects,
  through its own MSAA or the private FXAA fallback, gets an FXAA pass after the
  tone mapping. A scene with no tone-mapping effect still sheds its whole post
  chain. The controller suppresses only when that takes work off the frame. It
  compares the post chain the WebGL2 renderer drew last (`drawnPostEffects`)
  with the chain suppression leaves plus the FXAA pass the renderer appends
  (`suppressedPostFXAddsFXAA` reports it; WebGPU appends none). The drawn chain
  leaves out what the renderer drops: god rays and film grain at the survival
  tier, god rays with no physical sky, and a specular bloom the scene cannot
  draw. A post effect kind that no renderer knows is never drawn and weighs
  nothing. The FXAA pass reads nine texels per pixel where a vignette, a color
  grade or film grain reads one, so a chain whose only extra effects are
  single-pass color effects keeps them on a canvas that gets the FXAA pass,
  instead of trading them for a costlier pass. A bloom drawn below the default
  scale of 0.5 costs about what the FXAA pass costs, so it stays too. A chain
  that holds only tone mapping and FXAA, or whose other effects the survival
  tier removes or the renderer does not draw, does not suppress either. In these
  cases suppression spends no quality revision, starts no cooldown and emits no
  transition event. WebGPU reports no chain, so there the controller weighs the
  effects the scene holds (but not kinds no renderer knows). A scene whose only
  heavy effects are god rays, film grain or an unsupported specular bloom can
  still take the last step there, which costs no GPU time because WebGPU appends
  no FXAA. `data-gosx-scene3d-postfx` reads `enabled` while a tone-mapping
  effect remains. A canvas with its own MSAA now compiles the FXAA program at
  startup, with the other post programs, instead of on the first suppressed
  frame.

  The suppressed frame keeps an HDR render target, a full-screen tone-mapping
  pass and, where antialiasing is kept, an FXAA pass, which the old suppressed
  frame did not run. These figures come from the renderer's GPU timer in a test
  scene (physical sky and 40 meshes) on an Intel integrated GPU at 1280 by 720
  and an RTX 5070 Ti at 1920 by 1080. Each compares two chains within one page
  load, because absolute times differ between loads and sessions; none are
  given. On the private FXAA fallback, tone mapping with FXAA took 8 to 9
  percent more GPU time than the old FXAA-only frame. On a canvas without
  antialiasing the suppressed frame is tone mapping alone, which took 12 percent
  (integrated GPU) to 18 percent (RTX) more than the old direct frame. On the
  fallback canvas, tone mapping with FXAA took 7 to 15 percent less than the
  survival chain of bloom, tone mapping and FXAA, and 1 to 12 percent less than
  bloom at its default scale with tone mapping and no authored FXAA. It took 3
  to 8 percent more than a vignette with tone mapping or a color grade with tone
  mapping, which is why the controller leaves those chains alone. The bloom
  scale matters. On the integrated GPU, swapping bloom and tone mapping for tone
  mapping and FXAA took 1 to 3 percent less GPU time at the default scale of 0.5,
  but between 0.4 percent less and 2 percent more at scale 0.35, and 1 to 4
  percent more at 0.25. On the RTX the swap took 11 to 12 percent less at both
  0.5 and 0.35. The controller follows the integrated GPU, which is where it
  runs, so a bloom below the default scale weighs what FXAA weighs. Mip bloom
  ignores the scale: the swap took 4 to 5 percent less on the integrated GPU
  and 21 to 23 percent less on the RTX. MSAA canvases, WebGPU rendering of a
  suppressed scene, film grain, and Bon Voyage were not measured.

- Add the Go contract for a spectral ocean. `scene.Ocean` gains `Spectrum` (a
  JONSWAP wind sea with an optional swell; `scene.OceanPreset` returns the sea
  states "calm", "moderate", "rough" and "storm"), `Presentation`, `Masks` and
  `Wake` (`scene.OceanWake`). Normalization computes the read-only
  `SwellWaves`, `GraphParams`, `GraphTween` and `GraphNodes`, and it counts a
  NaN or infinite spectrum scalar as zero, the default.
  `scene.OceanSwellWaves` returns the strongest bins as plane waves. It
  normalizes its inputs as the SceneIR does, so it matches `Ocean.SwellWaves`
  bit for bit. `scene.OceanQuery` and the new `vessel.SwellWave` input of
  `vessel.Sea` follow those waves. The new `oceanspec` package computes the
  spectrum with package `det`, so every platform gets the same bits. An ocean
  without a `Spectrum` serializes and evaluates as before. Nothing in the
  browser runtime reads these fields yet, so a scene that sets them still draws
  the six-wave sea.

  Source compatibility: `scene.Ocean`, `vessel.SeaConfig` and `vessel.Sea` now
  hold slices or maps, so values of these types can no longer be compared with
  `==` or used as map keys. Compare their fields, or use `reflect.DeepEqual`.

- Deliver every call on an engine call channel. A shared signal keeps only its
  newest value, so two calls that one island handler wrote reached the engine as
  the second call alone, and the first never ran. The call signal can now hold a
  mailbox, an array of the calls that have no reply yet. `ServeCalls` runs each
  call whose ID is above the highest it has seen, in ID order, and writes one
  result for each. The page host removes answered calls from the list for a
  worker or native engine, and the engine does it on the main thread, through the
  new `trimCalls` method of the page's engine context; a handler only appends. A
  page watchdog now starts for each listed call. A signal that holds one call
  works as before, with one addition: when a writer sets two single calls in one
  batch, the result of the second lists the first in `Recent` with
  `Error: "overwritten"`, for up to `CallOptions.Recent` skipped IDs in a row. An
  engine from an older GoSX ignores an array, so a page that writes mailboxes
  needs an engine built with this version. `bootstrap-feature-engine-worker.js`
  grows from 36,541 to 37,395 bytes.

- Count the next call from `Result.Seen`, not from `Result.ID`. When the page
  times out calls 1 and 2 and call 1's real reply then arrives, `ID` goes back to
  1 while both IDs are taken, and a call numbered from it is ignored: it never
  runs and never times out. `Result` has a new field `Seen`, the highest call ID
  that the engine accepted or the page watched. The engine writes it with every
  result. The page writes it with `timeout` and `worker-crashed`, and writes a
  result again with the highest `Seen` published if a late reply carries a lower
  one, so `Seen` never goes down. Number a call above `Seen` and above every ID in your
  mailbox. An engine or a page from an older GoSX writes no `Seen`, and the field
  is then 0.

- Keep the value of recent replies. Several results written one after another
  can reach the page as the newest one alone, so `Result.Recent` entries now carry
  the reply's `Value` (`ResultRef.Value`) as well as its ID and error. The newest
  entries keep their value while they fit `CallOptions.RecentBytes`, 8 KiB by
  default; a negative number keeps none. `ResultRef.Kept` is true when the entry
  has its `Value`. An island decodes a key that is missing as the zero value, so
  only `Kept` tells a reply that was lost from one whose value is zero. `Recent`
  carries the error of a reply that failed, as before. An island that declares
  `Recent` entries with only `ID` and `Error` still decodes them.

- Add `wasm.ServeCallsAsync` and `host.ServeCallsAsync` for call handlers that
  block. `ServeCalls` runs the handler inside the JavaScript callback that
  delivers the call, so a handler that waits for a browser promise, OPFS or the
  network deadlocks the engine. `ServeCallsAsync` only queues the call there and
  runs the handler on a goroutine. Calls run one at a time in ID order, each
  result is written before the next call starts, and the page's `timeout` and
  `worker-crashed` rules apply as before. The same engine runs in a worker, on
  the main thread after a fallback, and in a desktop host
  (`desktop/enginehost`). On the main thread the engine has the browser write
  each result, and drop the answered calls from a mailbox, from the event loop,
  and waits for it. A write made from the goroutine, inside a call from Go into
  JavaScript, can run a Go subscriber inside that call, as the browser does for a
  function made with `js.FuncOf`: a nested call from JavaScript into Go, and Go's
  WebAssembly runtime can stop the program when two goroutines are in such calls
  at once. Before each handler runs, the engine
  writes the call's ID to `$channel.started` and waits until the page reports
  that value back on the engine's own subscription, which the page does only if
  it applied the write. The page stops taking an engine's writes before the
  engine hears that it is disposed: the browser revokes an engine's context
  before it calls `Dispose`, and the page host of a worker or native engine
  drops what the engine writes between asking it to dispose and the moment it
  handles the request. A call whose mark the page did not take therefore never
  starts in the old engine. An engine that mounts again on the same signals
  answers a call that started and has no result with `Error: "interrupted"` and
  does not run it again, and it runs each call that never started once, so a
  save or an order does not happen twice. A call that the old engine finished
  after the page began to dispose it comes back `interrupted` too, because the
  page dropped its reply. A write of the mark that fails, or a page that does
  not report it within `CallOptions.MarkTimeout` (30 s by default,
  `DefaultCallMarkTimeout`), answers the call with `Error: "not-started: ..."`,
  runs no handler, and lets the next call go on. That wait is not
  `CallOptions.Timeout`, the page's deadline for the client: a page whose main
  thread is busy for longer than `Timeout` reports the mark when it is free
  again; the handler starts then, the call finishes late, and its real reply
  replaces the page's `timeout`. A stall longer than `MarkTimeout` makes the
  queued calls come back `not-started` without running.
  `ServeCalls` has no such guard, and the documentation now says so. A transport
  must deliver a write to the writer's own subscription, as the page does for
  any other subscriber. Each call waits for one round trip to the page before
  its handler starts: about 0.3 ms per call in headless Chromium 156 on a busy
  host. A call that a writer of single calls skipped, and whose handler had
  already started, is listed in `Recent` as `interrupted`, not `overwritten`.

- Add `wasm.Context.SetSignalsFromEventLoop`, a `SetSignals` for code that runs
  on a goroutine of its own, such as a `ServeCallsAsync` handler that publishes
  state. On the main thread a write to a shared signal tells every subscriber
  before it returns, so a Go subscriber that the browser calls directly (a
  function made with `js.FuncOf`) runs inside the call from Go into JavaScript
  that makes the write: a nested call from JavaScript into Go. `SetSignal`,
  `SetSignals` and `SetChangedSignals` make their write inside such a call; this
  method has the browser make the write from the event loop, where no call from
  Go is pending, and waits for it. In a worker it is `SetSignals`.

- Add `wasm.Caller`, a Go client for a call channel, modelled on the one Bon
  Voyage wrote. It numbers calls, writes them to `$channel`, reads
  `$channel.result`, and returns each reply with the tag of its call, in order. By
  default it keeps one call written at a time, which works with every engine.
  `CallerOptions{Window: n}` keeps `n` calls written at once as a mailbox, and
  `CallerOptions{After: seen}` starts numbering above a `Seen` the engine has
  already published. The client also raises its count to the `Seen` of every
  result it is given. Bon Voyage's own tests for its client pass against it,
  through type aliases for `Caller`, `Reply` and the written call.

- Hold a Scene3D motion frame that arrives while the scene's models are still
  hydrating, then apply it when they commit, instead of rejecting it with
  `renderer-not-ready`. The wait ends at the call's `timeoutMS` (10 s by
  default), and the frame's fallbacks then apply; aborting its `signal` cancels
  the frame. A frame sent when no hydration is in flight, because nothing is
  declared or the load failed, still fails at once with `renderer-not-ready`
  and takes its fallbacks without delay. Crowds no longer need their first
  motion frames resent.

- Save the `game` clock remainder and the `Every` and `EveryInterval`
  accumulators in `Runtime.Snapshot`. A runtime restored from a save, a rollback
  or a replay baseline now takes its next steps and runs cadence systems on the
  same ticks, with the same `ctx.Delta`, as one that never stopped. Before,
  `Restore` zeroed the clock remainder and left the wrappers' gathered time as
  it was. Snapshots carry `"version": 2` (`game.RuntimeStateVersion`) and the
  fixed step that wrote them; a runtime with another fixed step still loads them
  and starts the clock remainder from zero. A wrapper takes the saved time of the
  wrapper that matches its system name, phase, kind, parameter and nesting.
  Version 1 snapshots still load, but they carry no wrapper times, so a restore
  from one now starts every wrapper from zero. It used to leave the wrappers as
  they were, which made the result depend on what the runtime had done before.
  `State`, which `sim.Runner` broadcasts every tick, keeps its size.

- Stop the `game` clock at the end of a `time.Duration` instead of wrapping.
  Game time ends at about 292 years, which is about 4.9 hours of play at a time
  scale of 525,600. A frame whose scaled time was longer than a `Duration` used
  to wrap to a negative time on amd64 and saturate on js/wasm, so the clock
  stalled, and a snapshot of it could not be loaded. Now such a frame counts as
  the longest `Duration`, the clock runs no step that would pass the end,
  `Every` and `EveryInterval` wrappers stop gathering at the longest `Duration`,
  and `Frame.DroppedDuration` reports the time that did not run. Frames that did
  not overflow are unchanged. The snapshot of a runtime in any of these states
  loads again.

- Add `game.Runtime.RestoreSnapshot`, which returns why a snapshot was refused
  (empty, malformed, newer than this build, or a time, clock or world that does
  not fit) and then changes nothing. `Runtime.Restore` keeps the
  `sim.Simulation` signature and still cannot report an error. `SaveCodec`
  snapshots now check the clock before they replace the world. Custom codecs can
  report errors through the new optional `game.SnapshotRestorer` interface or
  `SnapshotCodecFuncs.RestoreSnapshotFunc`.

- Add `sim.Runner.RestoreSnapshot` and the optional `sim.CheckedRestorer`
  interface, which `game.Runtime` implements. It loads a save into a running
  runner under the tick lock and returns the simulation's refusal. When the
  simulation refuses a snapshot, `Runner.Restore` and `RestoreSnapshot` now keep
  the runner frame and replay log; `Restore` used to move both to the refused
  snapshot.

- Keep WASM audio worklet messages when the page is slow to return the message
  buffer. The processor drained the reactor's ring every eighth render quantum
  and discarded the batch while the buffer was out, so a main-thread stall of
  about 21 ms at 48 kHz lost messages. It now parks one batch and then stops
  draining, so later messages wait in the reactor's ring and reach the page once,
  in order, after `b` returns the buffer. A fault in the parked batch is still
  reported at once with `f`, and its record also arrives in `m`, so pages that
  handle both should deduplicate. A fault queued after the parked batch waits for
  the first drain after `b` unless the reactor exports the new optional
  `msg_fault`; the processor polls it while it is not draining, posts `f` and
  stops playback at once, then keeps draining the ring until it is empty. The
  ring can now be full when draining resumes, so `MessageCapacity` must equal the
  reactor's per-call drain limit. A reactor that faults when its ring fills now
  stops playback when a stall outlasts the ring; before, the music went on and
  the messages were lost. Messages still queued in a reactor that an image
  replacement retires are discarded.

- Enable Scene3D adaptive quality by default, including effects and resolution
  reductions under load. Set `AdaptiveQuality: scene.Bool(false)` to opt out.
  The full tier starts at the capability DPR cap, telemetry reports rendered
  DPR, and rAF-only timing can recover quality after sustained clean cadence.

- Build the TinyGo runtime with 256 KB goroutine stacks (`-stack-size=256KB`).
  TinyGo's 64 KiB default cannot grow, and resolving deeply nested island
  trees during a JS event overran it, corrupting the WASM heap ("memory access
  out of bounds" in `runtime.alloc`, or `unreachable` from the stack canary).

- Add the bridge `list_methods` query and `gosxDesktop.refreshMethods()` so an
  engine mount can discover late native registrations before selecting its
  transport. Capability changes affect the next resolution only; live engines
  are never migrated.
- Add `enginehost.Options.DisableNative` for exact component names or `"*"` to
  intentionally use the WASM worker, with a quiet page-side fallback.
- Add opt-in Windows window-state persistence with versioned atomic storage,
  debounced move/resize saves, close flush, monitor-aware restoration and a
  centered primary-monitor fallback. macOS and Linux remain unsupported.

- Reuse live computed-value subscriptions when a recomputation reads the same
  ordered dependencies. Retain freshly tracked revisions, the replacement path
  for changed dependencies, batched reads, and disposal while reducing
  subscription allocation churn in islands and engines.

- Reject SceneIR transform and state patches with known non-patch edits before
  copying large mesh records. Cache scalar comparison fields from the authored
  patch types, retaining the JSON fallback for ambiguous comparisons.

- Match SceneIR records with one ID table instead of building two maps.
  Preserve the handling of repeated and empty IDs, sorted removals, and the
  order of updates and optional patches without mutating either snapshot.

- Keep invalid numeric alpha cutoffs from being proven equal in SceneIR diffs.
  Identical negative thresholds and standalone omitted values still reach the
  JSON rejection path instead of silently suppressing the update. Carrying
  omitzero fields keep their omission semantics, including nested records.

- Compare lowered material texture descriptors with generated typed field proofs
  during SceneIR updates, avoiding repeated reflection over texture slots.
  Nested schema and named-scalar checks retain the JSON fallback when a proof
  is stale or a comparison is ambiguous.

### Behavior changes to note when upgrading

- **A Scene3D camera that carries `TransitionMS` now eases in the page.** From
  `Scene3D.SetCamera`, a camera command, a Props update or a Presentation view,
  it used to cut to the pose, because the page read the field and dropped it.
  Now the page eases over that many milliseconds with the curve and fields of
  `scene.CameraTransition.Sample`, and the call returns at once. One field
  differs: Go mixes `PortraitFOV` linearly, and the page eases it only between
  two nonzero values and otherwise jumps to the new one. A newer camera replaces
  the move from the pose on screen. These end a move: a camera without
  `TransitionMS`, a Live camera event, the player's drag, wheel or key under
  orbit or fly controls, and, with `ControlZoom`, its wheel, `+` and `-` keys,
  pinch and pan (each sends the `gosx:scene3d:navigation` event). Reduced motion
  and a change of camera kind cut. `SetOrbit` changes the orbit and leaves a
  move running, and a camera for the pose a move is heading to keeps the move
  and still applies its orbit. A move that `CameraInputSignal` starts does not
  publish `CameraOutputSignal`; a move that a call starts does publish its
  steps, so bind the two signals to different names, or the echo has no
  `TransitionMS` and ends the move after its first step. **If you send a camera
  every frame with `TransitionMS` above zero, each frame now starts a new move
  and the view trails the camera you send. Set `TransitionMS` to zero on
  streamed cameras before you upgrade.**

## v0.57.24

### Fixed

- Preserve the caller-selected optimizer during docs deployment instead of
  prepending TinyGo's directory and silently selecting its bundled `wasm-opt`.
- Honor `TINYGO` in production CLI builds, including custom executable names and
  relative paths. An unavailable explicit compiler fails without a prebuilt
  fallback; explicit prebuilt mode and development builds retain their behavior.

## v0.57.23

- Hydrate islands declared in sibling GoSX files or relative-imported shared
  directories while preserving package boundaries and the declaring file's
  render context.
- Create dynamic SVG and MathML in the proper namespace, including HTML
  integration points, MathML annotations, and namespaced attributes.
- Keep island table paths aligned with server-added row groups. Preserve
  grouping through row insertion, section replacement and keyed reordering.
- Retain keyed row identity around compiler-identified whitespace and static
  siblings. Ambiguous structures keep positional reconciliation; ordinary
  fully keyed lists keep their existing path. Reuse row-key strings rather
  than allocating a new key per row while matching stable source anchors.

## v0.57.22

- Stream primitive instance counts, local transforms and normalized RGBA colors as
  one retained binary snapshot. Batches can shrink to zero and re-grow without
  resending geometry, materials or parent declarations. The typed Go
  `SetTransformColors` helper reuses packing storage; fixed-count transform
  frames and GLB pose streaming keep their established paths.
- Reject non-finite count/color snapshots before modifying live state, retire
  revision history on full declarations, and discard stale queued snapshots
  when a declaration changes during lazy codec loading. Preserve picking and
  shared parent transforms on WebGL and WebGPU.

## v0.57.21

- Retain two private pose wrappers per local binary-updated GLB instance instead
  of re-expanding every model each frame. Validate shared declarations once per
  batch, preserve atomic rejection and live skin playback, and retire cached
  wrappers across membership and palette changes. Parented, paletted, fitted,
  and pending declarations retain their established update path.

- Rotate an entire subtree around its shared local origin with `Group.Spin`.
  Preserve child-local transforms, nested parents, inherited scale, animation
  transport, and picking on both GPU backends and the Go renderer. Groups
  without spin keep their existing flattened representation.

- Colour crowd agents one by one. `MeshInstance.Color` tints an instance of an
  animated `InstancedGLBMesh`, so a body part that comes in five colours is one
  batch instead of five. The batch ships a palette and each instance a 1-based
  index (about 9 bytes per coloured agent for 1,000 agents; a colour string per
  agent would take 18), and a batch without colours keeps its old wire form. The
  WebGL pose and motion shaders read the tint as an instance attribute and the
  WebGPU crowd colour shader as a storage buffer; a colour uploads only when it
  changes. Vertex colours are not read: neither renderer's mesh path has them.

- Carry instanced meshes on a moving scene node. `InstancedMesh.ParentNode`
  names the node (a `Vessel.NodeID`, a model ID or an object ID); instance
  positions are then relative to it, and each render bundle composes the node's
  current world matrix into the transforms the WebGL2 and WebGPU renderers read.
  A ship that heaves, pitches and rolls under `DispatchVesselPose` now carries
  its windows, rails and lifeboats; before, the instances stayed where the scene
  first placed them. Unchanged composed transforms retain their GPU stream.
  The same parent search no longer picks a crowd agent as the node, so a
  crowd batch ID may start with its parent's ID.

- Skip unused normal preparation for unlit Scene3D line geometry in animated
  frames and static world bakes. Preserve lit colors, solid mesh normals, and
  lighting changes that invalidate cached geometry colors.

## v0.57.20

- Keep ocean rendering on the shared Scene3D animation clock in WebGL2 and
  WebGPU, matching vessel buoyancy through pause, seek, and resume. Use the same
  hardware wave tier for rendering and water queries.

- Prepare camera projection once per Scene3D frame and reuse camera-local line
  endpoints through clipping and screen projection. Preserve near-plane rounding,
  culling, resize behavior, and camera-independent world geometry caches.

- Prepare base rotation and drift once per animated object per frame in the Go
  Scene3D renderer. Reuse them for line and solid mesh positions and normals,
  preserving clip, spin, scale, parent transforms, and the static bake cache.

- Skip redundant dependency ownership lookups when a single reactive tracking
  window has already read a source. Preserve the first revision, nested and
  concurrent tracking isolation, and TinyGo's existing shared-scope path.

- Retain renderer-owned instance matrix and color preparation storage across
  fresh SceneIR bundles in WebGL2 and WebGPU. Preserve mutable inputs, palette
  changes, GPU-driven updates, palette reads bounded by the active count, and
  retirement when the last batch disappears.

- Retain WebGL2 instance stream snapshots across camera-only frames and upload
  only changed spans, preserving in-place edits, dirty ranges and buffer retirement.

- Reuse retired dependency storage for derived values and effects without
  recycling lists still read by a refresh. Avoid TinyGo WASM goroutine-identity
  lookups and a constant-key tracking map while preserving native Go isolation.

- Compile authored Selena vertex texture sampling through SceneIR. Expose only
  vertex-sampled textures to the WebGPU vertex stage and reject unsupported
  WebGL device limits before shader compilation, retaining material fallbacks.
- Bound an orbit's pitch on each side, and give it a floor. `scene.Orbit` gains
  `MinPitch` and `MaxPitch` (radians of camera elevation above the target's
  horizon; pointers, because zero is valid) and `MinHeight` (a world y the
  camera never goes below, at any distance). `PitchLimit` stays the symmetric
  shorthand. A drag, inertia, a key, a zoom or a camera command all stop on the
  range and the floor, so a preset aimed near the waterline cannot orbit under
  the sea. The floor is a fixed height; it does not follow the waves.

- Change a mounted Scene3D scene's orbit target, distance limits and pitch limit
  after mount. Put `scene.Orbit` on a camera (`PerspectiveCamera.Orbit`,
  `IRCamera.Orbit`) and the orbit controls take the new target when the camera
  command runs, so mouse orbit continues around it. `Scene3D.SetOrbit` (and the
  page-side `__gosx.scene3d.setOrbit` and handle `setOrbit`) changes them alone:
  the camera keeps its position and turns to the new target. Props with
  `Controls: ControlOrbit` carry `ControlTarget` and the control limits in the
  canonical camera record, so a Go-side scene update that changes them reaches
  the mounted controls.

- Apply a dispatched `SetCamera` command to the built-in camera controls.
  `Scene3D.Dispatch` with a camera command used to update only the scene state,
  and orbit, fly and first-person controls kept their own camera, so the camera
  never moved once the user had touched it. It now takes the same path as
  `Scene3D.SetCamera` and publishes the new camera.

- Add `wasm.EachFrame`, the way to write a loop in a page-side Go WASM engine.
  A loop made only of Scene3D calls never lets the browser draw or handle
  input, because each call waits on an already-resolved promise: the page
  freezes for the length of the loop. `EachFrame` runs a step once per visible
  animation frame, pauses while the page is hidden, and ends with its context.
  See docs/engine-frame-loop.md.

- Boot multi-component Go WASM modules in engine workers. Worker startup
  accepts each module-local factory and mounts only the requested component,
  matching page-side registration. Wrong tokens, duplicate names and factory
  registrations after synchronous module startup are rejected.

- Serve the current Go WASM build from a development server. A hashed Go WASM
  module is revalidated on each reload (`no-cache` with an ETag), a compressed
  sidecar older than its file is not used, and a request for an older hash gets
  the manifest's current build for that module. A production server still
  serves a hashed file as immutable and never remaps a hash.

- Reuse live computed-value subscriptions when a recomputation reads the same
  ordered dependencies. Retain freshly tracked revisions, the replacement path
  for changed dependencies, batched reads, and disposal while reducing
  subscription allocation churn in islands and engines.

- Reject SceneIR transform and state patches with known non-patch edits before
  copying large mesh records. Cache scalar comparison fields from the authored
  patch types, retaining the JSON fallback for ambiguous comparisons.

- Match SceneIR records with one ID table instead of building two maps.
  Preserve the handling of repeated and empty IDs, sorted removals, and the
  order of updates and optional patches without mutating either snapshot.

- Keep invalid numeric alpha cutoffs from being proven equal in SceneIR diffs.
  Identical negative thresholds and standalone omitted values still reach the
  JSON rejection path instead of silently suppressing the update. Carrying
  omitzero fields keep their omission semantics, including nested records.

- Compare lowered material texture descriptors with generated typed field proofs
  during SceneIR updates, avoiding repeated reflection over texture slots.
  Nested schema and named-scalar checks retain the JSON fallback when a proof
  is stale or a comparison is ambiguous.

## v0.57.19

- Select Scene3D model-map variants by each mount's delivery profile and actual
  WebGL or WebGPU texture capabilities. Low and standard require compatible
  built KTX2 maps, including bounded uncompressed variants on devices without
  BC support; unsupported or failed variants return preparation errors rather
  than loading full-size authored images. Preserve material role and color-space
  metadata for external, embedded, and data-URI glTF images. One sRGB image can
  serve base color and emissive maps; transparent materials require a
  four-channel alpha-preserving variant.
- Add `Surface.ApplyTextureProfile` to prepare target maps and rehydrate active
  models before committing a live quality change. Failed, canceled, superseded,
  or stale changes retain the last working textured scene. Existing cached maps
  from the old profile may remain resident after a switch. BC5 normal maps are
  rejected until the shaders reconstruct their missing Z channel.

- Reuse mount-owned decoded model scopes when revisiting the same texture
  profile, backend, capabilities and manifest. Retire obsolete manifest scopes
  and evict their model-cache entries on disposal; late asynchronous decodes
  cannot repopulate a retired scope.

- Recover failed material textures through explicit Scene3D model preparation on
  the existing WebGL or WebGPU renderer. Concurrent preparations share one retry;
  normal drawing keeps settled cache behavior without repeated image requests.
  Retain cached records and ignore superseded image callbacks.

- Reduce SceneIR comparison CPU and temporary patch allocations with generated,
  schema-checked ObjectIR equality proofs, including embedded model records.
  Transform and interaction updates
  avoid copying whole mesh records on the common path while preserving the
  reference JSON fallback for ambiguous values and mixed edits.

- Reduce allocation churn in `signal.Derive` and `signal.Watch` dependency
  tracking, including computed values used by islands and Scene3D engines.
  Reuse cleared tracking scratch with bounded capacity while preserving
  goroutine isolation, nested tracking and fresh derived reads inside `Batch`.

- Let islands talk to a worker engine with typed request and reply, a paced
  view and a visible status, with no page JavaScript. `wasm.ServeCalls` answers
  `engine.Call` values written to a shared signal with `engine.Result` values on
  `<channel>.result`: it ignores repeated IDs, answers bad arguments with an
  error, handles a call written before it subscribed, and keeps the last replies
  in `Recent`. On a worker engine the page fails a call with `timeout` or
  `worker-crashed` when no reply comes. `wasm.NewView` sends the newest state
  at most once per `MinInterval` and only after the page applied the previous
  batch, skips unchanged signals, and pauses while the tab is hidden. The page
  writes `engine.WorkerStatus` to `$gosx.engine.<id>` on boot, mount, fallback,
  crash and dispose. `engine.Config.Worker: WorkerRequired` never runs the engine
  on the main thread, and `ForceWorkerFallback` forces the fallback from the
  server for tests (the JavaScript `__gosx_engine_worker_disable` still works).
  `scene.DispatchVesselPose` and `DispatchVesselCutaway` now work from an engine
  worker. `bootstrap-feature-engine-worker.js` grows from 28,462 to 33,566 bytes
  raw (9,351 to 10,837 gzip, 8,682 to 10,130 Brotli) and now has a size budget; no
  other bundle changes. `docs/engine-worker.md` no longer says the worker needs
  no JavaScript for everything: only signals, calls, views and status are
  JavaScript-free.

- Add large powered ships to GoSX. The new deterministic `vessel` package models
  a powered displacement hull (power roughly proportional to speed cubed,
  rudder or pod steering with turning circles and stopping distances, roll and
  pitch from the wave field, optional stabilizers) with expedition, liner and
  megaship presets, and gives the same bits on js/wasm, amd64 and arm64
  (checked on a real Apple Silicon Mac). `Vessel.ExternalPose` lets Go own a
  vessel's pose: send `scene.VesselPoseFrame` (wire format GSV1, 62 bytes for one
  ship) with `scene.DispatchVesselPose`; the browser runs no sailing physics and
  blends between ticks, and walkers, wake and `ParentNode` crowds follow.
  `Vessel.Decks` gives a ship many walkable decks (polygons with holes and stair
  ramps, generated from short `vessel.DeckPlan` descriptions or
  `vessel.StandardLayout`); `vessel.Layout` also answers deck, route, stairs and
  lift-capacity queries for simulation. `Vessel.Cutaway` and
  `scene.DispatchVesselCutaway` hide or ghost everything above a deck and can
  slice the hull; parented crowd agents above the cut are culled and cast no
  shadow. The cutaway works on WebGL only. For a 290 m, 14-deck liner with 2,900
  parented agents, a 10 Hz tick is 13.6 KB and the mean frame costs 0.66 ms of
  main thread in Node. Sailing vessels behave as before. Several Scene3D size
  targets rise by the measured growth. See `docs/scene3d-powered-vessels.md`.

- Add two opt-in features for thousands of animated agents on a moving ship.
  `scene.PartialMotionFrame` (wire format GSP5) names each agent by slot and
  carries only the agents that changed; send it with
  `scene.DispatchPartialMotionFrame` or `scene.EncodePartialMotionFrame`, after
  a full `MotionFrame` has stated every agent. The browser merges queued
  partial frames, rejects one built for a different batch size, and copies only
  the changed slots into the renderer. `InstancedGLBMesh.ParentNode` makes a
  batch ride a scene node: instance transforms and motion frames are relative
  to the node, and the renderer applies the node's world matrix once per frame,
  including a pose computed in the browser, as `scene.Vessel` does. Culling,
  depth sorting, shadows and picking use the parented positions. For 5,000
  agents with 5% changing per 10 Hz tick, a tick drops from 513,917 to 23,279
  bytes and its decode and apply time from 27 ms to 1.2 ms (Node benchmark).
  The WebGL and WebGPU crowd paths follow a parent; a selected agent of a parented
  batch draws without an outline. A per-instance `ParentMatrix` is still
  rejected in motion frames. Existing crowds and frames behave as before. See
  `docs/scene3d-crowd-motion.md`.
- Draw animated crowds on the WebGPU renderer. A scene that sets `PreferWebGPU`
  now hydrates its `InstancedGLBMesh` agents as crowd batches, and the WebGPU
  renderer draws them with the same features as WebGL: palette-skinned poses,
  `MotionFrame` motion with GPU interpolation, `PartialMotionFrame` updates that
  upload only the changed slot runs, `ParentNode`, and shadows. The batch record
  and the planner are shared with WebGL. `scene.GPUDriven` now covers crowd
  batches too: one compute dispatch per batch culls every agent against the
  camera frustum, and with `Occlusion` the main pass runs in two phases and a
  Hi-Z pyramid built from that frame's depth hides the agents behind decks and
  walls, with no per-agent work on the CPU. A frustum cull changes no pixel; Hi-Z
  removes only stray pixels that an occluded agent leaks through a wall (26 to 30
  of 230,400 in the 5,000 and 7,800 agent ship benchmark, where it draws 45% and
  44% of the agents). Measured on SwiftShader, not on a GPU: main thread 1.3 to
  2.9 ms per frame for 5,000 to 7,800 agents. Limits: agents are not GPU pick
  targets on WebGPU, crowd materials draw without detail layers, and water and
  ocean reflection passes skip crowds. See `docs/scene3d-crowd-motion.md`.
- Fix GPU-driven instancing in the shipped WebGPU bundle. The bundle build
  strips the indentation of the renderer's WGSL and renames its locals, so the
  host's text anchors never matched, and a `GPUDriven` scene with an eligible
  instanced mesh failed over to WebGL2 on its first frame. The host now matches its anchors without depending on
  indentation or local names.
- Run the fighting input controller without a hub socket. `HubInputConfig.Sink`
  `"signal"` with `SignalName` (register it with `Manifest.AddLocalInput`)
  publishes each closed frame's absolute held samples, `[{player, dir, btn,
  frame}]` with both players in local mode, to a shared signal that a Go WASM
  engine reads. It uses the same per-frame latch and same-turn edge writes as
  `HeldMode: "absolute"`, and makes a game's own keyboard, touch and pad
  reading unnecessary. Hub input is unchanged.

- Add `Scene3D.Live(ctx, event, data)` to `engine/wasm` and
  `window.__gosx.scene3d.live`, which feed a named Live event to a mounted
  scene through the same path as a hub event. Engines no longer need to
  dispatch the internal `gosx:hub:event` document event.

- Add the `arcade-audio` feature chunk (`RequireFeature("arcade-audio")`) so a
  page without hubs gets `window.__gosx.arcadeAudio`. Several bundle size
  targets rise by the measured growth.
- Add engine workers: set `engine.Config{Runtime: engine.RuntimeGoWASM, Thread:
  engine.ThreadWorker}` and GoSX runs the Go WASM engine in a dedicated Web
  Worker instead of the main thread. Apps write no JavaScript; `Thread` defaults
  to the main thread, so existing engines do not change. If the browser cannot
  start the worker, the engine falls back to the main thread and the runtime
  reports why (`Context.ThreadFallbackReason`, a `gosx:engine:thread-fallback`
  event). In the worker, `game/loop` and `game/host.FrameSourceJS` run on a
  fixed-rate timer clock (60 Hz by default) and `Hidden()` follows the page's
  visibility; the new `loop.Driver.RunWhileHidden` keeps a simulation stepping in
  a hidden tab. Binary frames (GSP2, GSP3, GSP4, GSXI) and signal batches reach
  the page as transferred buffers and go to the same Scene3D and signal code as
  on the main thread. `scene.Surface`, `StreamWriter` and the frame dispatchers
  work in a worker; `Context.Scene3DByID` targets a mount by id. Page input is
  forwarded to the worker with timestamps (`host.NewForwardedInput`, a
  `game/gamepad` source). `netplay/client` works in a worker: the page keeps the
  `RTCPeerConnection` and transfers the data channel to the worker where the
  browser allows it, and relays datagrams over the port where it does not. In
  headless Chrome 153 a worker engine held 60.0 frames per second while the page
  was busy 60% of the time (a main-thread engine ran at 34), and in a tab hidden
  for 25 s the worker clock kept 60 ticks per second while a page timer ran at
  about 1. The new chunk `bootstrap-feature-engine-worker.js` loads only for
  pages with a worker engine; the engines chunk grows by 246 bytes. New make
  targets: `test-engine-worker-wasm`, `test-engine-worker-browser`,
  `test-engine-worker-hidden`. See `docs/engine-worker.md`.

- Add sampled clip frames to Scene3D, so an app can pose a skinned model from
  its own simulation clock. Declare `scene.Model{ID: ..., ClipSampled: true}`,
  then send `scene.ClipFrame` (up to four layers per model: clip name or
  index, exact clip time, weight, loop flag) through `scene.DispatchClipFrame`
  or `window.__gosx.scene3d.dispatchClipFrame`. The new binary frame type GSP4
  takes 11 bytes per layer, with no JSON per frame. The browser runs no clock
  for a sampled model, and the same layers give the same pose after a jump
  backwards (a rollback) or forwards. Time past a clip's end wraps for a
  looping layer and holds the last key otherwise. Clip root motion is ignored
  by default (horizontal translation of root nodes keeps its authored value);
  `Model.RootMotion` applies it. Existing models and `PoseFrame`/`MotionFrame`
  behave as before. Evaluating a frame allocates almost nothing in steady
  state. The IR mesh node (`IRMeshNode`) also carries `clipSampled` and
  `rootMotion`. See `docs/scene3d-clip-frames.md`.

- Add `m31labs.dev/gosx/det`, assembly-free and fusion-proof versions of Exp,
  Exp2, Log, Log2, Log10, Pow, Sin, Cos, Tan, Asin, Acos, Atan, Atan2, Hypot,
  Sinh, Cosh and Tanh that return the same bits on js/wasm, amd64 and arm64,
  plus `det.MulAdd`. Add `det/parity` to record and compare per-step state
  hashes, `gosx detlint` and `gosx-detlint` (a `go vet -vettool`) to check
  packages marked `//gosx:deterministic`, and the make targets
  `test-det-parity`, `test-det-parity-arm64-remote`,
  `build-det-parity-darwin-arm64` and `lint-deterministic`. See
  `docs/deterministic-simulation.md`. Go 1.26's `math.Log` on amd64 returns
  wrong values for subnormal inputs; `det.Log` does not.

- Make `physics` bit-identical whether or not the build fuses a multiply and an
  add. The package is now marked `//gosx:deterministic`: float products are
  rounded explicitly, `math.Sin/Cos/Acos/Atan2/Hypot` became `det` calls, and
  the static broadphase prune walks slots in index order instead of ranging a
  map. The parity corpus now passes at `GOAMD64=v3` and on arm64.
- Add `HubInputConfig.HeldMode = "absolute"` for fighting hubs whose simulation
  derives press edges and resolves opposite directions itself. Each sample
  carries `dir` (wire contract, bit mask: left 1, right 2, up 4, down 8, with
  no client SOCD and no forward/back mapping by player slot), `btn` (bit mask:
  LP 1, HP 2, LK 4, HK 8, Guard 16; 32 is reserved for Transform) and `frame` (a local sample frame number, +1 per animation frame). All
  samples in one frame combine by one latch rule for keyboard, touch and
  gamepad: buttons are OR-ed and directions take the last sample, so a press
  and release inside one frame still counts. Edge sends still go out in the
  same event turn. Default behavior is unchanged.
- Add `netplay`, a transport-agnostic rollback netcode engine for two-player
  deterministic simulations, standard library only. `Session` predicts the
  remote input, rolls back within one tick, stalls at an 8-frame prediction
  window, syncs frame advantage and exchanges confirmed-frame checksums over a
  versioned binary packet under 1,200 bytes. `Relay` forwards packets, verifies
  checksums with a native copy of the game, repairs a desync with its `Save`
  blob, flags late inputs and streams delayed inputs to spectators.
  `EventLedger` starts, cancels or keeps presentation effects after a rollback.
  Replays are versioned and refuse a different simulation identity; the
  `netplay-identity` generator hashes sources, data files, the Go version and
  an optional det version. `LossyNet` and `Loopback` are in-process transports.
  Ten thousand seeded lossy sessions agree with zero desyncs, and a steady-state
  frame allocates nothing on native and js/wasm. See `docs/netplay.md`.

- Add a network transport for `netplay`: WebRTC data channels between browsers
  and a Go relay, with a WebSocket fallback. Apps write no JavaScript. The relay
  uses `m31labs.dev/gosx/netplay/webrtc`, a nested Go module that holds the
  only pion dependency, so the core `go.mod` gains no requirements and the
  js/wasm build imports no pion. `webrtc.Server` answers browser offers over the
  hub WebSocket, opens one unordered, zero-retransmit data channel per peer,
  takes STUN and TURN servers from `webrtc.Config`, and gives the relay a
  `Link` per client that answers on the path the client uses. In the browser,
  `netplay/client.Dial` returns a `netplay.Transport`; after a timeout, or when
  WebRTC fails, it uses hub binary frames and reports `Degraded()`. A page
  loads the new `bootstrap-feature-netplay.js` chunk (4,353 bytes, none for
  other pages) through `RequireFeature("netplay")`. New core packages:
  `netplay/signal` (signaling messages with size limits and validation),
  `netplay/hubnet` and `netplay/dgram`. `hub.Hub.SendBinary` sends one binary
  frame to one client, and `hubclient` gains `Options.OnBinary` and
  `Client.SendBinary`; before, `hubclient` dropped every binary frame. Native
  `hubclient` writes are now serialized. Make targets: `test-netplay-webrtc`
  and `test-netplay-browser`. See `docs/netplay.md`.

- Keep derived reads current inside batched actions and source observers,
  preserving cached descendants when a derived value stays equal. Match the
  same settled reads and callback order in AOT islands. Deliver shared peers
  once after each handler, before the writer returns its final patches.

## v0.57.18

- Preserve asset fitting through retained model updates, keep Water shapes
  pickable through selection changes, and match their refraction and shadows to
  the selected geometry. Clear inactive object and shadow targets consistently.
- Keep retained navigation stylesheets connected when head order has not changed,
  preventing unstyled flashes during enhanced page updates. Let applications
  claim local history entries through the cancelable `gosx:popstate` event,
  preserving in-place editor selection during Back and Forward.
- Derive GPU-driven shaders from emitted production shader strings as well as
  source strings. Report actual benchmark backend/fallback state in the UI and
  exported measurements instead of attributing failed submissions to WebGPU.
- Repair demo diagnostics overflow, preview anchor offsets, Checkers disclosure
  flow and renderer status, chart hydration defaults, Greeter labeling, and
  keyboard dismissal of the documentation's mobile menu.
- Build list auto-keys directly without formatting and boxing overhead,
  preserving source identity and full-width integer indices.
- Add opt-in rigid-model CPU geometry preparation without hidden scene nodes.
  Reuse prepared streams on first hydration; reject animated or skinned assets
  instead of freezing them. GPU buffer and shader work remains first-render work.

- Settle individual shared-signal writes through the same reader boundary as
  batches. Derived values update on the same write, and nested observer writes
  produce one settled island update while preserving each signal notification.

- Reconcile shared-signal batch readers after notifications and derived values
  have settled. Each affected island evaluates once per store batch, preserving
  individual signal events and reentrant observer updates. Group subscriptions,
  reuse the pending-reader queue, and ignore callbacks from retired programs.
  Remove repeated canonical lookups and JSON string-to-byte round trips.
- Fix a data race in `sim`: a spectator join read `Simulation.Snapshot` on the
  HTTP goroutine while the tick goroutine ran `Tick`. The runner now serializes
  all calls into the simulation.
- Make `game.Runtime.ApplyNetworkInputs` order-stable: inputs apply in ascending
  player ID order, so event order and the last pointer position no longer depend
  on map iteration. Add `sim.SortedPlayerIDs` and `sim.EachInput`.
- Store default `game` snapshot time as integer nanoseconds (`timeNanos`),
  still reading older `timeSeconds` snapshots. Add `sim.Runner.Restore`, which
  also restores the frame counter, and extend `sim.ReplayLog` with `Initial`,
  `InitialFrame`, `Seed` and `Truncated`. New `Options.Seed` and
  `Options.ReplayMaxFrames`. Replay now takes one extra `Snapshot` call at start.
- Add `sim.Options` `Broadcaster`, `RingSize` (`sim.RingDisabled`),
  `SnapshotEvery`, `BroadcastEvery`, `CatchUpBudget`, `InputQueue` and
  `InputQueueDepth`; `sim.NewBinarySnapshotBroadcaster`; `Runner.Pause`,
  `Resume`, `SetSpeed`, `ReceiveInputAt` and `SnapshotAt`; and
  `TickEvent.Behind`. Defaults keep the previous behavior.
- Add `game.Clock` and `game.Runtime` pause and time scale, `Frame.RealDelta`,
  `Frame.Steps`, `Context.Tick`, and the `game.Every` and `game.EveryInterval`
  system cadence wrappers. `Frame.Delta` is now game time (unchanged at scale
  1). A default `MaxDelta` no longer clamps a coarse `FixedStep` below one step.
- Add `game.SaveCodec` to export and import `World` entities, registered
  component columns and resources, and a `SnapshotCodec` helper that includes
  them.
- Send fighting-mode hub input on key and touch edges. A mapped key or touch
  control that changes held state now sends the full input state in the same
  event turn instead of waiting up to `SendEveryMS` for the timer. Key repeat,
  typing in inputs, textareas and contenteditable, and states identical to the
  last send are skipped, and window blur sends the release. The timer still
  polls gamepads. Set `HubInputConfig.DisableEdgeSend` to keep timer-only sends.

- Add `HubInputConfig.ReadyWhen` (`"scene-committed"`) so a fighting hub sends
  its ready event only after the socket opens, a Scene3D mount reports
  `data-gosx-scene3d-ready` and `data-gosx-scene3d-model-hydration-committed`,
  and two animation frames pass. It sends at most once per socket, so it holds
  across reconnects and enhanced navigation. Default behavior is unchanged.
- Cut the per-frame main-thread cost of animated crowds. A WebGL
  crowd (palette-skinned `InstancedGLB` actors or GSP3 motion batches) now
  reaches the render bundle as one record per batch instead of one per agent,
  and the batch keeps that record from frame to frame. Moving agents, pose
  frames and motion frames bump a batch revision; the renderer repacks and
  uploads a batch only when its revision changes. The prepared scene no longer
  rebuilds when only the camera, the viewport or opaque mesh depth changes, and
  translucent objects still sort by the current camera. At 5,000 agents, bundle
  plus planner time falls from about 26 ms to about 1 ms per frame in the Node
  benchmark (`node client/js/scene3d-crowd-frame.bench.mjs`). The color pass
  now culls a crowd batch as a whole rather than agent by agent; every agent
  still casts shadows.

- Preserve signed 64-bit integer values in shared-signal JSON batches, including
  nested IDs and counters. State snapshots and event batches use the same exact
  decoder as individual writes, so adjacent large IDs remain distinct.

- Freeze inactive windows in long Go scene timeline sequences using existing
  clamp signals. Steady playback samples the active bucket and selection path;
  gaps, cuts and reverse seeks retain their native poses. Sequences of eight or
  fewer tweens per property retain identical motion programs.

- Preserve all wide-integer bits in strict state-snapshot comparisons. Compare
  packed metadata once and reject non-finite numbers with the existing payload
  bits, keeping the core runtime under its wire limit.

- Bind Go scene timelines to motion programs with `Timeline.BindMotion`.
  Existing Go playback controls now seek node and camera sequences alongside
  DOM and Selena animation, including exact cuts, holds and backward seeks.
  Preserve exact tween/mix endpoints and authored zero map/clamp bounds.

- Keep single-key motion tracks constant through invalid clock values and
  timeline offsets, preventing a NaN seek from panicking the evaluator.

- Use logarithmic keyframe lookup for long motion tracks, preserving exact
  interpolation, arbitrary seeks and allocation-free sampling. Short tracks
  retain their linear lookup path.

- Accept Go's `append(slice, first, second)` spelling with individual element
  arguments in island expressions. Lower to existing immutable VM operations,
  preserve handler shadowing, and demonstrate a live collection in the docs.
  Preserve slice element types in strict island loops and project typed implicit
  event values into server Go handlers without adding runtime instructions.

- Apply `browser.Focus` after native event defaults so disabling the clicked
  control cannot steal the requested focus. Cancel queued focus when its island
  has been replaced during navigation.

- Add typed Hub document views with debounced editing, server-rendered previews,
  presence, UTF-16 remote carets, reconnect recovery and navigation cleanup in an
  optional browser host. Replace the collaboration demo's application script
  with the GoSX binding and keep preview parsing on the server.

- Enforce `content.MDPPOptions.Sanitize` in the GoSX content renderer. Preserve
  Markdown formatting and source positions while removing executable URL
  schemes, active embeds, active form controls and framework dispatch attributes.

- Compose static `func()` callback props inside islands. Same-file views forward
  parent-owned handlers without another VM or runtime instructions. Check
  callback ownership and signatures, keep callbacks out of serialized data, and
  prove forwarded bindings during scalar AOT admission.

- Lower VM engine-surface packages together so Go helpers, struct layouts and
  file-local import aliases work across source files. Preserve source locations
  in compiler diagnostics, retain callable functions from every file, and reject
  packages that exceed the VM expression limit before IDs can wrap.

- Keep declarative action buttons disabled while reading the response body,
  including failed responses, and restore them before the result updates focus.
  Slow response bodies no longer invite an early second click.

- Reuse TinyGo package caches across production rebuilds with stable runtime
  source directories. Each build stages current sources, with process locks
  and temporary-directory fallback for concurrent or unavailable workspaces.

- Add adapter details to native Scene3D status bindings, including backend
  fallback updates. Motion docs use these bindings without a page script.

- Make copy controls ready before engine startup completes and restore their
  readiness after navigation. Docs use the framework handler directly.

- Reduce steady WebGPU uploads by sharing material uniforms and batching
  retained mesh transforms. Skip settled transforms, bound changed matrices
  to one upload span, and preserve exact command validation during bundle replay.

- Send enhanced GET and HEAD form fields in the URL query. Preserve repeated
  controls, unrelated query parameters and the clicked submit button's value.

- Add `command.Action.Submit`, a CSS selector for a managed form or its submit
  button. The workbench calls `requestSubmit` on it, so a chord submits through
  the page's managed form path. `commands.list()` rows carry `submit`.
- Add opt-in workbench drag handles with pointer capture, cancellation, fine
  adjustment, reset, keyboard controls and synchronized ARIA values. Share the
  input chunk's pointer gesture helper with controller drag-and-drop.
- Bind CSS custom properties to shared signals and data attributes, upgrade plain
  tab links to accessible tabs, and mirror native details to shared open state.
  Bind new elements after region swaps and publish the hashed input URL on
  workbench pages without controllers.
- Add splitpane, dock, tabs and collapsible UI recipes. Layout signals can persist
  through controller storage; document the controls in `docs/workbench.md`.

- Keep the entire `data-gosx-*` framework namespace, style and `srcdoc` out of
  attribute spreads, including Scene3D mount attributes. Write trusted framework
  attributes explicitly; unresolved component fallbacks preserve them.
  Declarative attribute bindings now allow only inert text, boolean, application
  data and ARIA attributes, plus safe HTTP(S) and relative `href` values. They
  cannot write framework attributes, CSRF tokens, HTML documents or SVG animation
  targets, or introduce executable URLs through ASCII control characters.

- Reuse template, CSS, metadata, and runtime-manifest lookups in production
  mode (`GOSX_ENV=production` or `prod`). Restart after replacing build files;
  `GOSX_DEV=1` keeps file-change checks active.

- Preserve integer JSON literals in Scene3D props during hydration, including
  values above the exact float64 integer range.

- Make `sky.blur` take effect on WebGPU image environment maps, matching
  WebGL. Scenes tuned on WebGPU now look blurrier where blur is set.

- Add pre-Build trusted proxy policies and one cached `ClientIP` resolver.
  Normalize genuine peers and bounded X-Forwarded-For chains without changing
  RemoteAddr or origin policies. Nested handlers and completion observers share
  the result; malformed or repeated headers fall back to the peer.

- Reject authored `data-gosx-on-*`, `data-gosx-handler` and `data-gosx-path`
  attributes (any letter case) on HTML elements inside a `//gosx:island`
  component: `gosx check` and the build now report the attribute as reserved
  and suggest a `data-app-*` name. The island renderer also drops any such
  attribute from a resolved node before it appends its own dispatch markers.
  Before this, HTML kept the first duplicate, so an authored
  `data-gosx-on-click={expr}` beat the real marker and a runtime value could
  choose which handler fired. Other authored `data-gosx-*` names (`data-gosx-link`,
  `data-gosx-region`) are unchanged. Island components reject `{...spread}`
  at compile time; server renderers also filter reserved names from spreads.
  Server component renderers and the WASM
  VM also discard these names. Browser attribute patches, navigation and
  declarative bindings cannot change dispatch markers; generated event
  bindings use dedicated dispatch patch operations. Regenerate the browser
  runtime and WASM together when updating. ABI version 4 rejects older WASM;
  the current WASM also negotiates dispatch op support with the separately
  loaded patch chunk and falls back to legacy attribute ops when needed.
  Current patch chunks also accept legacy marker ops from an ABI-3 bootstrap.
  Handwritten `RenderIsland` content can bind trusted handlers with
  `gosx.DispatchAttr("click", "handler")`; ordinary attributes and spreads
  cannot manufacture these markers.
- Cap Scene3D main canvases at 2,073,600 backing pixels and ambient animation
  at 60 fps by default. Input and transitions follow the display. Set
  `Props.MaxPixels` to another positive budget or `scene.MaxPixelsUnbounded`,
  an explicit `Props.MinDevicePixelRatio` overrides the default pixel budget.
  Set `Props.MaxFrameRate` above 60 or use `FramePacing: "vsync-divisor"`
  to opt out of the ambient cap.

- Upgrade gotreesitter to v0.56.0. Explicit generic signal constructors that
  were silently dropped now lower correctly, and valid Go that previously
  produced ERROR nodes now parses. Parse allocations are about 98% lower.
- Disable unused WebGL canvas MSAA for initial, undeferred Scene3D post
  effects by default, and remove depth buffers from color-only post targets.
  If the post chain turns off, FXAA retains edge filtering. Explicit
  `Props.MSAASamples` preserves the authored canvas multisampling request.

## v0.57.17

- Add the macOS desktop backend on darwin/amd64 and darwin/arm64: an `NSWindow`
  hosting `WKWebView`, built with `CGO_ENABLED=0`. Support navigation, HTML,
  scripts, lifecycle callbacks, native menus and Edit responder roles, window
  size limits, URL opening and message alerts. Call `App.Run` from the main
  goroutine.
- Add native macOS open/save panels, Finder document delivery and Go/WKWebView
  messaging. HTML file inputs support single/multiple files and directories;
  JavaScript alert, confirm and prompt dialogs use native panels.
- Fit the initial macOS web view to the window's actual content bounds after
  AppKit constrains an oversized window. Keep the web view fitted on resize.
- Report typed desktop service and window availability from synchronous
  registered-method metadata. Partial or unbound service proxies no longer
  advertise privacy or diagnostics support; Bind/Unbind updates current and
  future pages. Hosts without metadata report availability as false while
  explicit service operations and raw bridge calls remain usable.
- Replace superseded Windows document-start scripts instead of retaining a
  script for every service update, and wait for initial bootstrap registration
  before navigation. Immediate preload errors preserve the prior binding and
  metadata.
- Share a Go-authored motion transport across DOM, Scene3D and Selena shader
  surfaces, with play, pause, seek, reverse, replay and named labels. Shader
  clocks follow absolute scene time on WebGL and WebGPU; semantic playback
  controls and capture use the same transport.
- Add optional Go-authored SVG morphs and prepared Scene3D command transitions
  on the shared motion lifecycle. Compatible SVG geometry and prepared scene
  poses support absolute forward and reverse sampling; incompatible SVG
  geometry falls back to a valid destination path and fade.
- Add `Program.SampleTrack` for per-key easing, anticipation, overshoot, holds
  and stepped timing from a playhead or scalar input. Compose same-element DOM
  bindings, apply scene overrides before geometry baking and material interning,
  and preserve finite timelines without the optional scalar-track adapter.
- Reuse canonical WebGL authored shader program keys across frames and retain
  dense immutable Scene3D world geometry within an 8 MiB shared cache. Preserve
  layout invalidation, exact geometry, disposal and stale-owner cleanup.
- Simplify Blackglass mobile controls into compact, exclusive GoSX panels while
  preserving touch steering, keyboard support and the mounted scene.

## v0.57.16

- Keep typed browser audio worklet contracts independent of server HTTP asset
  delivery. JS/WASM imports exclude the HTTP handler and its TLS dependencies;
  unused worklets no longer initialize or retain the processor asset. Portable
  `Path` and `Source` APIs retain the same content-addressed processor, while
  native `Handler` serving, HEAD, cache policy and ETags remain unchanged.

## v0.57.15

- Add opt-in Scene3D frame requests to atomic command batches and typed
  `scene.Surface.OnFrameSubmitted` receipts. A receipt requires the current
  owning renderer and hydration generation, a complete submitted composition,
  and every requested live model primitive in the color pass. Pending shaders,
  stale owners and shadow-only draws cannot acknowledge the request. Submission
  does not certify GPU completion or display presentation.
- Preserve renderer outcomes through water-only and combined world/water
  composition. Scene readiness now follows successful full-frame submission;
  shader preparation continues to schedule retries.
- Charge crowd bounds preprocessing for actual vertex influences and active
  joint corners, sharing immutable source work across primitives while retaining
  the bounded-work guard. Full imported rigs can use native crowd rendering
  without an inflated preprocessing estimate forcing fallback.
- Apply packed pose frames only to their requested actor batches. Unrelated
  props and effects retain their committed transforms and playback state;
  membership validation and atomic declaration replacement remain intact.

## v0.57.14

- Preserve live WebGL sampler bindings when PNG, HDR and KTX2 textures upload
  asynchronously. Settled texture resources invalidate the retained material
  cache; failed uploads restore bindings and report terminal failure.
- Add opt-in `scene.Surface.PrepareModels` to decode selected models and upload
  their material maps in the mounted renderer's cache. Context cancellation,
  disposal and renderer replacement terminate preparation. Shader and vertex
  buffer warming, and scene-generation commit, remain separate steps.

## v0.57.13

- Keep browser telemetry fetches pending until the native response body has
  completed, including bodyless 204 responses. Failed body reads follow the
  existing failure accounting instead of being counted as accepted delivery.
- Fracture the Blackglass demo coastline and refine its shore materials and
  authored coastal assets.

## v0.57.12

- Add `Hub.BroadcastBinarySnapshot(epoch, baseline, delta)` for application
  state that can replace older pending updates. Each client retains at most a
  pending keyframe baseline and the newest independently decodable delta;
  baseline ordering, stale epoch handling and fair reliable traffic remain
  explicit. Existing text, ordinary binary and CRDT queues keep their behavior.
- Report intentional snapshot replacements through `SnapshotStats` and
  `TrafficEvent.Snapshot` / `Replaced`, separately from full-queue drops and
  slow-client eviction. Document immutable payload ownership and socket
  buffering limits in `docs/hub-snapshots.md`.

## v0.57.11

- Reset additive blending before WebGL post-processing so retained intermediate
  targets replace prior pixels and preserve authored effects across frames.
- Keep detail derivatives in the shared WebGPU PBR color function. WebGL detail uses the existing reflection fallback on 16-slot contexts and retains HDR IBL when 17 or more slots are available.

- WebGPU requests the 17 sampled-texture slots needed by rich PBR detail layouts on capable adapters, while preserving stricter manifest limits and baseline-adapter defaults.
- Retain immutable imported skeletal bind geometry across animation frames.
  Ordinary GPU-skinned meshes update joint matrices without rescanning or
  reuploading unchanged vertex attributes. Morph and node-rebaked geometry
  remain mutable; revision changes and owner disposal invalidate retained buffers.
- Add spatial transmission thickness, geometric specular antialiasing and
  selective specular bloom to typed Scene3D materials on WebGL2 and WebGPU.
  Unsupported selective-bloom paths report a diagnostic and skip the effect.

- Match controller key chords exactly by default: Ctrl+Shift+Z no longer fires a
  Ctrl+Z binding. Add a second binding or set `AnyModifiers: true` to retain
  subset matching. Unlisted Shift remains allowed for single symbol keys such
  as `?` and `+`; letters, digits and Space retain exact matching.
- Add the `command` package, `hydrate.Manifest.Commands` and
  `server.PageRuntime.Commands`. The opt-in workbench chunk dispatches exact
  platform-aware chords, checks shared signal conditions, handles reserved
  commands, and connects command buttons to actions and `aria-keyshortcuts`.
- Bootstrap pages that require feature chunks even without islands, engines,
  hubs or controllers, using the selective core loader and required chunks.
- Add `desktop.MenuItem.Accelerator` as a menu shortcut display label. Page
  commands handle keystrokes; the label installs no native accelerator table.

## v0.57.10

- Preserve rendered text, authored whitespace, adjacent children, multiline
  expressions and preformatted content when running `gosx fmt`. Attribute
  normalization and wrapping remain available without changing child content.
- Add `browser.Document.InstantiateTemplate` for detached deep copies of a
  server-authored HTML template's single element root. Engines can retain child
  handles and update text or attributes without rebuilding markup. Missing IDs,
  unsupported templates and native builds return an invalid element.

## v0.57.9

- Keep presentation-only browser engines dependency-light: finite scene
  playback uses `game/host` directly, and geometry asset HTTP serving compiles
  only for native targets. This removes unintended game-driver and HTTP/TLS
  dependencies from authored browser WASM modules. Native geometry handler
  behavior is unchanged; browser code should use the geometry asset data APIs.
- Add a transitive browser import-graph test that prevents game-driver and
  server dependencies from returning through engine adapters.

## v0.57.8

- Add typed browser DOM, lazy event access, timers, attribute observers,
  cancellable fetch, navigation, clipboard, fullscreen, telemetry consent and
  desktop services in `client/browser`. `engine/wasm.Context.MountElement`
  exposes a typed engine mount. Owned listeners and timers have explicit
  disposal; native request guards do not call Go on every network request.
- Add explicit local/session storage with denied-access and bounded-key
  snapshot handling, plus a dependency-light `hub/socket` browser transport
  shared by `hub/client`. Binary message bytes are borrowed during callbacks
  and reuse receive storage; callers must copy before retaining them.
- Add dependency-light `game/audio/host` with typed gain/filter/panner/delay
  automation and offset playback. Existing `game/audio` constructors remain
  compatible. Closing a host cancels asynchronous waits and releases owned
  voices without changing scheduled loop boundaries.
- Add typed server telemetry preloads and desktop host startup/recovery
  bootstraps. Applications supply consent, message names and presentation as
  data. GoSX owns origin checks, single-flight polling, retry/navigation,
  safe script encoding and unload cleanup.
- Add `scene.Surface` and `scene.StreamWriter` for retained browser mounts.
  Instance streams reuse Go and JavaScript buffers, reject reentrant writes,
  refresh mount handles after recovery, and preload the shared codec without
  fabricated geometry. `InstanceStreamFrame.EncodeInto` preserves the existing
  wire format with zero steady-state allocations.
- Build configured standard-Go application WASM modules with production
  stripping, hashed artifacts, compression sidecars and a matching loader.
  `gosx build --prod --go-wasm-only --output <dir>` runs this module pipeline
  without rebuilding the framework runtime, server or unrelated assets.

## v0.57.7

- Stop the shared gamepad provider's idle polling when controllers are absent
  or the document is hidden. Clear stale button and axis signals on disconnect,
  visibility loss, and disposal; connection and visibility events wake polling.

- Retain WebGPU detail resources while atlas pipelines validate. Scenes with
  detailed materials now resume rendering after validation instead of allocating
  a new atlas and pipeline on every frame without presenting to the canvas.

- Add dependency-light `game/host` browser frame and gamepad adapters for
  presentation-only WASM engines. Existing `game/loop` and `game/gamepad`
  adapters remain compatible aliases; using the host adapters directly avoids
  importing the server game runtime and compiler into browser modules.

- Add manifest-driven runtime feature chunks. A page names an opt-in chunk with
  `hydrate.Manifest.RequireFeature`, `island.Renderer.RequireFeature` or
  `server.PageRuntime.RequireFeature`; the manifest carries it in `features`,
  `build.json` records it under `runtime.features`, and the document contract
  publishes a flat `bootstrapFeature<Name>Path` key for it (`engine-bridge`
  becomes `bootstrapFeatureEngineBridgePath`; the six existing chunk keys are
  unchanged). The browser loader derives the key from the name, fetches the
  chunk once, and hands it the feature API, which now includes
  `ensureBootstrapFeature`. `gosx build`, `gosx export`, `gosx dev` and the
  runtime asset server serve any `bootstrap-feature-<name>.js` listed in
  `runtime.features`. `island.Renderer.FeaturePaths()`,
  `server.PageRuntime.FeaturePaths()` and `server.DocumentContext.FeaturePaths`
  expose the chunk URLs; `island.Summary` and `server.PageRuntimeSummary` are
  unchanged and stay comparable with `==`.
- Add `api.registerCapabilityProbe(name, fn)` to the feature API. A feature chunk
  can answer a `requiredCapabilities` name the runtime does not know. An unknown
  name with no probe stays unsupported and is not cached, so a probe that
  registers later takes effect.
- Add inert core seams that later chunks switch on: `window.__gosx.editQueue`
  (used for `data-gosx-queue` forms and actions, and the `queue` option of
  `submitAction`), `window.__gosx.editConflict` (a hook for 409 responses to
  managed forms), `window.__gosx.goWASMBootToken` (set only while a Go-WASM
  module runs its registration phase), and an engine `toolchain` pick of
  `window.__gosx.tinyGoWASMCtor`. Without those hooks, behavior does not change.
- Owner-approved one-time M0 core change: `bootstrap-runtime.js` grows by 403 B
  raw, `bootstrap-lite.js` by 155 B and `navigation-runtime.min.js` by 318 B.
  The video selective runtime route budget rises from 288,689 to 289,289 raw and
  from 73,139 to 73,439 brotli, and the `/demos/scene3d/` `jsWireBytes` wire
  budget rises from 258,118 to 260,973 and the scaffold `/counter/` `jsWireBytes`
  wire budget from 87,617 to 87,942; no other size budget changes.
- `RequireFeature` rejects a name whose contract key collides with another
  required feature or a legacy chunk's key (`a1` and `a-1`, or `text-layout`
  and `textlayout`), and the error names both. `hydrate.FeatureContractKey`
  returns the key for a name.
- A page that names `islands`, `engines`, `hubs`, `controllers` or `textlayout`
  with `RequireFeature` now publishes that chunk's contract field and preload
  link even when it has no matching entry, so static export copies the chunk.
  One renderer function decides each page's chunk set for every consumer.
- `RequireFeature("scene3d")` is rejected: the Scene3D chunk loads only for a
  `GoSXScene3D` engine, and the loader would wait for a script the renderer does
  not emit. The other legacy names (`islands`, `engines`, `hubs`, `controllers`,
  `textlayout`) stay accepted and load by fetch.
- A failed or missing feature chunk now disables only that feature instead of
  blocking every mount; the loader logs one error naming the feature and its URL.
  Queued form submits count as in
  flight, so refresh ticks do not swap the DOM under them. The Go-WASM boot token
  is cleared even when `go.run` throws.

- Islands: `onWheel` (non-passive), `onDblClick`, `onContextMenu` and
  `onLostPointerCapture`; event fields `offsetX`, `offsetY` (viewport position
  minus the handler element's bounding box, borders included, transforms not
  undone), `elementWidth`, `elementHeight`, `deltaX`, `deltaY` and `deltaMode`;
  and `browser.CapturePointer(id)` and `browser.ReleasePointer(id)`. A capture ends
  as the Pointer Events specification defines (after `pointerup` or
  `pointercancel`, on `ReleasePointer`, or when the element leaves the
  document); disposing an island does not release it early. On islands built without event metadata, a
  wheel handler present at hydration is non-passive; one added later still
  fires, but `browser.PreventDefault()` cannot block scrolling. Rebuilding with
  the current `gosx` gives full wheel support. See
  `docs/island-events.md`.
- Diagnostics: an island handler attribute that no runtime name mapper resolves
  (`onMouseDown`, `onScroll`, `onKey`) now produces a warning with a source
  position and a "did you mean" suggestion. It does not fail the build, and the
  spellings that already resolved (`onKeydown`, `onPointerdown`, `onDragstart`)
  stay accepted. Nothing breaks, so there is no migration step.
- Size budgets (decision 0014 exception, owner-approved 2026-10-08 at +536 raw
  for `bootstrap-feature-islands.js` and +539 raw for the legacy `bootstrap.js`
  monolith): the gesture events grow the islands chunk by 390 raw bytes (18,766
  to 19,156) and the monolith by 390 (1,910,682 to 1,911,072).
- Cache bounded readiness snapshots without rerunning checks or retaining request
  IDs and errors. LastReadiness reports unknown before a probe, UTC completion
  time, and completeness when more than 64 checks exist. Panicking checks fail
  readiness and are disabled with a fixed log class.

- Attach built-in request aggregates once at the App observer owner. Route
  labels use the admitted catalog, response bytes come from its writer, and
  the in-flight gauge covers application middleware. RequestStartObserver
  adds an optional bounded entry callback without another request context.

- Request observers report accepted response body bytes and successful hijacks.
  The first final status wins; interim responses, ReaderFrom and response
  controller operations retain their HTTP behavior. Nested observers share
  route metadata, and file actions mark their registered dispatch pattern.

- Expose typed activity kind registration and Begin after the lifecycle,
  participant and event owners are complete. Enable accepts memory activities,
  and receipts explicitly distinguish memory acknowledgement from durability.
  A bounded catalog retains 256 acknowledged parent IDs without final records.

- Queue copied activity events through one fixed count and byte budget on the
  existing telemetry worker. In-flight records keep their reservations, event
  caps and rejected writes preserve truthful terminal totals, and accepted
  sequence order follows queue admission. No event history or sink is implicit.

- Add bounded activity seats with revision-checked field replacement, one
  active connection reference, idempotent joins and leaves, monotonic presence
  time and frozen final totals. Consented human links are copied and trimmed
  to preserve final capacity; bots and unconsented refs persist no client data.

- Add the activity lifecycle owner with copied revision-checked projections,
  reserved immutable finals, monotonic duration, frozen loop health and shared
  memory receipts. Source drain preserves admitted work; idle and shutdown
  finals run on the existing worker without application encoders. Public
  construction follows the participant and event owners.

- Reserve finite activity kind and codec declarations before route admission.
  Dimensions share fixed metric labels, complete-kind admission is atomic,
  and metadata/staging capacity shares one bounded arena with hub attachments
  and route tables. Public activity lifecycles follow in the next slice.

- Add a portable, bounded MemorySink test helper with synchronized record and
  byte admission, copied readers and one injected failure per operation.
  Its zero value uses 128 records and 1 MiB. Memory acceptance makes no local
  durability promise. The sink contract precedes the bounded worker slice.

- Add immutable typed telemetry records with a schema-1 JSONL envelope,
  deterministic field order, UTC observations, CRC-32C and copied payload
  views. Framework-only constructors reject invalid identities and finite
  field, record and retained-memory cap violations. Unknown optional tick
  health is omitted. Record writers preserve wrapped error identities while
  exposing fixed error text.

- Reserve default telemetry aggregate families before route admission, with
  whole page/error reservations and shared page duration histograms. Operation
  and explicitly attached auth observers use finite startup labels; degradation
  accepts declared components. Request writer, runtime, readiness, scheduler
  and client ingress attachment follow their owner seams.

- Add typed telemetry domain codecs and copied field views with finite enum,
  array, nesting and byte limits. Eight staging leases isolate synchronous
  encoders; invalid fields and encoder failures discard the whole projection.
  Domain JSON sorts keys, preserves finite numbers and uses milliseconds for
  duration values. Activity registration and records follow separately.

- Add optional whole-tick simulation and visible-frame observers at the existing
  ticker and animation owners. Simulation lag uses elapsed scheduled deadlines;
  timing includes the existing single snapshot and state broadcast. Nil observers
  skip timing reads. Frame observers are fixed before Start and run outside locks.

- Add finite loop kinds and a shared arena for 256 lifetime health meters.
  Observe records whole ticks with zero warm allocations. Health copies bins
  under the instance lock and scans outside it; scoped tokens end once.
  Closing a meter leaves the application's runtime owner in control.

- Start the telemetry close deadline at Flush or Close, after source drain.
  Shutdown Signal stops admission; collector wakes keep source subscriptions
  alive until the flush phase starts.

- Register bounded hub telemetry groups with finite event and disconnect labels,
  exact logical payload counts, sampled queue depths, control RTT, and slow-client
  counters. Attachments release automatically when pumps finish, and telemetry
  shutdown preserves source-drain callbacks before removing its subscriptions.
  Counted histogram observations preserve coalesced broadcast samples atomically.

- Keep observed hub control pings on a fixed 54-second schedule, using the
  existing writer timer with a cadence that divides the ping period. Ping
  sequences start from cryptographic per-connection randomness. Invalid
  slow-client policy logs a fixed class at most once per minute.
- Slow-client checks follow the shared hub tick and scale the drop threshold to
  the elapsed window.
- Hub Close waits for application enqueue callbacks as well as pumps. Release
  locks that callbacks may acquire before Close. The framework-only telemetry
  observer slot requires an internal authority key; observer conflicts match
  the telemetry conflict class. Queue samples describe depth before an accepted
  enqueue, including zero. TrafficEvent.Dropped/Count and nil-client Message
  callbacks extend the observer contract: Message accounts for all drops, so
  Broadcast's drop summary must not be added again. SlowClientPolicy.Validate
  and ErrInvalidSlowClient are explicit policy-validation API extensions.

- Keep peer-controlled WebSocket close text out of hub read diagnostics. Normal
  peer closes are quiet; other failures report only a fixed transport class.

- Add measured WebSocket control-ping RTT with matching sequence payloads and
  once-only timeouts. Queue sampling reports text and binary depth independently,
  and all full-buffer drops remain visible. Broadcast samples coalesce by depth
  and preserve counts outside fanout locks, with no additional recipient scan.
  One optional telemetry subscriber has its own reservation and sampling policy.
  Opt-in slow-client eviction uses interval drop deltas and the existing pump
  timer; it does not increase the 54-second ping frequency or add a scanner.
- Stage `gosx init` before publishing files with no-clobber writes. Existing
  files and symlinks below the destination cause a conflict; root symlinks work.
  Late failures roll back files still owned by the invocation on a best-effort
  basis. The app template uses component syntax for `Page`, `NotFoundPage` and
  `ErrorPage`. Dependency resolution runs in staging; offline failures and
  destinations containing any existing Go files prompt a final `go mod tidy`,
  because existing packages outside `app/` are not staged.
- Add `gosx deploy check [--json] dist` to validate server launch files, bundle
  policy, asset checksums and compressed sidecars, and exported pages before
  uploading a production bundle. Accept `server/app.exe` for Windows bundles.
  Exit codes are 0 for success, 1 for failed checks and 2 for usage errors.
  The check never starts the application.

- Selena `CustomMaterial.VertexGLSL` and `FragmentGLSL` now contain GLSL ES 3.00
  for WebGL2 instead of ES 1.00. `bindings.Layout` no longer lists WebGL1
  extensions or `GLSceneSizeUniform`; post shaders use the quad and bottom-left
  texture origin. Hosts supplying these fields to WebGL1 must switch to WebGL2
  or supply separately compiled ES 1.00 shaders and their own binding layout.
- Add `SelenaMaterialOptions.Targets`, `SelenaTargetRequirements` and the
  `ShaderProgram(target)` accessors on `CustomMaterial`, `IRMaterial` and
  `engine.RenderMaterial`. Requested artifacts travel through both browser scene
  payloads and native bundles. `FrameStats.MaterialFallbacks` and native preview
  diagnostics report custom mesh programs replaced by the standard shader.
- Report skipped optional `wasm-opt` passes instead of silently keeping the
  compiled WASM. Missing tools warn once per build; failed passes include
  optimizer output in one complete warning and remove temporary output.
- Clean up the unused, unreleased Scene3D recovery asset, setter, and
  `buildmanifest.RuntimeAssets` and `RuntimePaths` fields.


- Add transactional aggregate telemetry setup with one maintenance worker and
  one named application shutdown hook. Disabled handles own no resources;
  failed setup removes its reservation. Shared close deadlines retain unfinished
  owners, and clock or logger panics expose fixed error classes. The shared close
  work keeps the earlier of the first caller's deadline and a 20-second limit;
  caller cancellation ends only that caller's wait. Catalog admission is private
  to the server callback, which also seals inactive registries at Build. Process
  start time is captured once during initialization, independently of Enable;
  clock failures have their own fixed drop reason.
  Native features remain unavailable on WebAssembly. Listener, subsystem and record adapters
  follow in their own slices; selecting them returns a fixed unsupported class.

- Accept telemetry listener `off` case-insensitively, reject Unix paths that
  exceed the platform address limit, and allow a nonempty environment credential
  to replace its code-configured token or file source. Two environment sources
  for the same credential remain an error.

- Add pure telemetry defaults and bounded, redacted option validation, plus
  portable wall/elapsed clock types and a deterministic fake clock. Wall jumps
  do not advance elapsed deadlines, and tickers need no conversion goroutine.
  Native attachment and feature implementations follow in separate slices.
  Unimplemented opt-in features return a fixed unsupported configuration error.
  Listener validation rejects short, malformed and shared credentials, requires
  authentication for non-loopback IPs, and rejects DNS listener names. Empty
  environment variables preserve code settings; environment enables cannot
  override an explicit Disabled flag. Credential files are read at startup.
- Catalog observer configuration errors use the `server:` namespace while
  retaining their configuration identities for error inspection.

- Expose bounded, copied catalogs of registered observation patterns, merging
  method sets across mounts without expanding router-relative paths. App head
  decorators now reach mounted router pages and errors through their existing
  page state and document render; `Context.Pattern` identifies the registered
  owner pattern before decoration. Catalog limits count registered routes;
  page error rows are derived without displacing pages. Selection orders paths
  before kind priority and retains at most twice the route limit. Page-panic
  errors retain the registered page pattern in request and document metadata.
- Independently check retained gauge and histogram heap, including their
  leased snapshot storage, against the existing byte reservations.

- Export bounded, copied metric snapshots and deterministic Prometheus text
  with shared admission, consistent histogram buckets, and a 2 MiB output cap.
  Snapshot adapters can retain an explicit clone within their own capacity.
  Snapshot labels, histogram scratch and series slices reserve their actual
  bounded capacity; the default request inventory fits the unchanged budget.
  Network adapters must render into their own buffer and release the snapshot
  lease before writing a response.
- Insert single metric tuple admissions into their sorted position instead of
  sorting the whole family. Retained-heap checks cover counters, gauges and
  histograms under the existing memory reservations.

- Add a bounded metric registry with finite label domains, atomic tuple batches,
  scalar sample and byte reservations, sealed registration, and consistent
  counter, gauge, and histogram instruments. Application families cannot use
  the framework's reserved `gosx_` prefix, or labels starting with `__`.
  Batch admission sorts once and reserves measured object and slice capacity;
  counters and gauges retain no unused histogram state. The default request
  metric inventory fits the unchanged sample and byte budgets.
- App shutdown is terminal. The HTTP server drains before scheduled work,
  followed by resource Drain and Flush hooks. Scheduled cancellation preserves
  `context.Canceled`; deadline shutdowns reserve time for hooks even when a
  cancelled task is still stopping.
- `scheduled.Scheduler.ShutdownGrace` exposes the configured cooperative window
  so the server can honor it when coordinating a deadline shutdown.

- Add named App shutdown hooks: drain HTTP and scheduled work before source
  drains, then flush in reverse registration order. Concurrent shutdown callers
  share one terminal pipeline and respect their own deadlines; `/readyz` reports
  draining. Scheduled runs cancel after 30 seconds without a deadline. With a
  deadline, cancellation uses a reserve of five seconds or a quarter of the
  remaining time, whichever is greater. Scheduler joining leaves half the
  smaller of that reserve and the time remaining after HTTP drains for hooks.
  Every Drain and Flush is then attempted with
  the shared context. Lifecycle configuration errors use the server namespace.
  `Scheduler.StopContext` stops admission and cancels on its context deadline
  without allocating waiter goroutines. The legacy `Stop(grace)` also bounds
  its cancellation wait to one additional grace window and preserves Canceled
  as the task cancellation cause.
  `UseShutdownSource` registers an existing resource owner through a structural
  signal/drain contract. Hub shutdown integration stays in the hub package, so
  ordinary server imports do not acquire a WebSocket dependency.
- Hub closing retires every observer and drains admitted callbacks before
  delivering Closed. Closed is the final callback, including after Close returns;
  callbacks must remain bounded and cannot wait for that same hub to close.

- Add additive hub observers configured before the first connection, with
  logical payload bytes, broadcast drops, handler timing, and fixed lifecycle
  classifications. Connection rejections are separate from malformed and
  rate-limited messages; observers preserve existing hub panic diagnostics.
  Embed `NoopObserver` for future callbacks. Closing detaches subscriptions
  before `Closed` and drains admitted callbacks before completion.
  `Hub.Close(ctx)` rejects upgrades and waits for connection
  pumps within each caller's deadline; unfinished owners retain subscriptions.
- Record `gzipSize` and `brotliSize` for compressed assets in `build.json`.
  Choose compatible WASM runtimes by Brotli size, then gzip or raw size when
  metadata is absent, with raw size and path as deterministic tie-breaks.

- Serve page navigation as a content-hashed, immutable runtime asset with
  precompressed gzip and Brotli representations, reducing HTML bytes and
  request-time compression. Static exports include the asset. Defer execution
  until parsing finishes, before bootstrap, so it does not delay first paint.
  Each page makes one more script request. Proxies, CDNs and auth middleware
  must allow `/gosx/assets/runtime/navigation.*.js`.
  **Migration:** code running while HTML is parsed (inline body scripts and
  `ctx.ManagedScript`/`ctx.LifecycleScript` without `defer`) must wait for
  `DOMContentLoaded` before calling `window.__gosx.navigation`,
  `window.__gosx_page_nav`, `window.__gosx_submit_action` or `window.__gosx.cues`.
  For example: `document.addEventListener("DOMContentLoaded", () => window.__gosx.navigation.revalidate(), { once: true });`.
  On streamed pages, the runtime waits for the last fragment and parsing to
  finish; links and managed forms use native behavior until then.

- Add controller payload projections and named intent events, pointer drag/drop
  with correlated Scene3D/native ray hits, and modal
  focus owners with inert backgrounds and return focus. The input runtime loads
  only for configured input or storage contracts and releases its state on page disposal. Go-WASM
  engines can consume typed requests with `wasm.SubscribeSignal[T]` and publish
  native hits with `Context.SetSignal`.

- Ship the controller input chunk in dev servers and static exports as well as
  production builds. Cancel pending controller mounts on page disposal, end
  tap gestures with a cancellation phase, and wrap modal Tab navigation to
  the first or last control independently of initial focus.

- Define controller-local pick ray and hit types, preserving the scene JSON
  shape without linking scene rendering dependencies into ordinary servers.

- Use the selective bootstrap and relay for preview pages without loading the
  islands feature chunk. Island-free previews now start the WASM signal bridge
  inside an iframe or with `gosx-preview=1`; preview context persists for the
  tab session across navigation. Public visitors do not start the preview bridge
  or preload its WASM. Older assets without the selective bootstrap retain the
  compatibility path.

## v0.57.6

- Apply Scene3D `SetTransformCommand` to a `Model` root ID. Retained rigid
  models update their parent matrices while preserving imported primitive
  materials, immutable geometry, and GPU residency. Commands during asset
  loading supersede stale hydration; fitted models retain their fit scale.
- Keep compatible committed actors moving while newcomers load; failed or
  superseded hydration cannot restore an older pose or retain retired wrappers.
  Cache explicit instanced CPU skin/node/morph playback owners across pose and
  membership updates, retain zero-scale nonnegative instances, defer early
  binary pose frames until hydration commits, and bound playback ownership to
  the current scene membership.

- Preserve public immutable caching for framework runtime JS/WASM, emitted
  assets, hashed images and versioned public assets when global auth middleware
  reads the session on every request. Classify resolved assets explicitly;
  cookies, session writes, HTML/data, session variance and private policies
  still force private caching.
- Stop exposing `GET /_gosx/scheduled` on the public listener by default.
  Building an app no longer creates a scheduler. The deprecated
  `App.EnablePublicScheduledStatus()` opt-in lasts one minor release; protect
  it with application authentication. Scheduled status handlers now return at
  most 64 tasks, omit progress/error text, and report the fixed `task_failed`
  error class. The response header `X-GoSX-Snapshot-Complete` reports truncation.

- Compare projects against the CLI binary's compiled GoSX module version,
  including pseudo-versions. Development builds retain the release fallback;
  mismatched versions still report the matching install command.

- Export `signal.NewShared[T]` and `signal.Shared[T]` for typed native Go and
  island authoring. Native calls create independent values; browser lowering
  retains the existing shared `$name` contract.
- Keep `gosx perf` runtime-ready wrappers stable across bootstrap chaining and
  reassignment. Saved callbacks retain their original handler, preventing
  recursion and recording readiness once.
- Skip the prerender subprocess when there are no static routes. Set
  `build.prerender.enabled` to `false` to build production assets and a server
  without starting an app that requires authentication or database setup.

- Keep file pages with `Load` or `Actions` dynamic unless their route config
  explicitly enables prerendering. Warn when an opted-in loader page has no
  revalidation window. Cookie and authorization bypasses now render the origin
  route at exported trailing-slash URLs. Dynamic file pages also accept exact
  trailing-slash URLs.

## v0.57.5

### Security: passkey enrollment and magic-link delivery (auth)

This release fixes two account-takeover flaws in the optional `auth` package
(advisory GHSA-847f-9jr3-mfqp). Upgrade if your application mounts the WebAuthn
or magic-link handlers.

- Passkey enrollment resolves the user from trusted server state (the signed-in
  session, or `WebAuthnOptions.RegistrationUser` for authorized sign-up) and
  never from the request body. Registration no longer signs users in and keeps
  existing session privileges ([#451](https://github.com/odvcencio/gosx/pull/451)).
- Memory and Redis credential stores reject duplicate credential IDs atomically.
  Anonymous login no longer discloses a user's credential IDs and uses
  discoverable credentials.
- Magic links fail closed without a configured `Sender`; responses never include
  the sign-in link.

**Breaking:** configure `MagicLinkOptions.Sender`, mount session, auth and CSRF
middleware before the auth handlers, use `WebAuthnOptions.RegistrationUser` for
sign-up flows, and make custom credential stores reject duplicate IDs atomically.
The docs app's local magic-link demo now prints its link to the server log.

### Security: safe session secrets in new apps

- The scaffold refuses to start outside development with a missing or
  placeholder `SESSION_SECRET`, generates a random development secret, and
  ignores `.env`. Export and prerender give local child processes a fresh random
  secret and bind them to loopback, keeping numeric `PORT` values working
  ([#447](https://github.com/odvcencio/gosx/pull/447)).

### Fixed

- Compression honors explicit encoding exclusions and preserves output that was
  already committed before a connection is hijacked
  ([#448](https://github.com/odvcencio/gosx/pull/448)).
- Scene3D glass keeps transparent canvases, explicit pixel caps, background
  colors across quality tiers, additive blending and volume settings on
  instanced and imported meshes ([#449](https://github.com/odvcencio/gosx/pull/449)).
- Scene3D ocean and water: removing an ocean through Go diffs or typed
  commands, adding one after mount, paused water systems, horizon fog over dry
  bathymetry, failed water shaders blanking the renderer, a leaked readiness
  listener on abandoned mounts, and drifting clouds keeping the render loop
  active ([#450](https://github.com/odvcencio/gosx/pull/450)).
- Push CI installs TinyGo for the race tests that need it, so push and PR runs
  cover the same tests ([#446](https://github.com/odvcencio/gosx/pull/446)).

### Added

- Scene3D ambient occlusion, contact shadows and TAA with safe fallbacks
  ([#438](https://github.com/odvcencio/gosx/pull/438)).
- The Blackglass Beach walkable demo in the docs app, with open ocean,
  bathymetry and glass refraction ([#440](https://github.com/odvcencio/gosx/pull/440)).

## v0.57.4

### Fixed: responsive scenes inside scaled containers

- Measure responsive Scene3D canvases in local CSS coordinates. Fitted slides
  no longer shrink projected labels or clip a fill-height canvas when an
  ancestor is scaled.
- Position the label layer relative to the canvas in the mount's coordinate
  system, preserving padding, borders and the backing-pixel budget.
- Cover scaled containers with viewport regression tests and refresh the
  published performance receipts for this runtime.

## v0.57.3

### Fixed: shader shapes beside retained meshes on WebGPU

- Size shared world-baked vertex streams independently of retained meshes.
  Large retained geometry no longer replaces smaller custom shader geometry
  with default positions and UVs, restoring the API box in GoSX Slides scenes.
- Verify exact shared vertex uploads in both mesh orders and visible shader
  pixels in the Slides browser regression.

## v0.57.2

### Added: default response compression

- Enable negotiated Brotli and gzip delivery for eligible text responses, with
  shared encoding policy for generated sidecars, servers and edge workers.
- Document deployment behavior and opt-out; compressed wire budgets track the
  new default.

### Added: controllable Scene3D animation clock

- Mounted Scene3D handles expose `getAnimationClock` and `setAnimationClock`
  for absolute declarative animation and shader time, including backward seeks.
- Resume starts from the new frame baseline without adding paused wall time.
  Stateful simulations and event-driven glTF mixers require their own replay state.
- Refresh the docs performance receipt with hardware WebGPU/WebGL measurements
  and update the reviewed runtime size allocations for the clock controls.

### Fixed: tiling normal maps from glTF

- A `KHR_texture_transform` scale on `normalTexture` alone (a detail map that
  tiles while base colour spans the mesh) now reaches the WebGL2 and WebGPU
  shaders as `normalUVScale`. Before, the loader baked only the base colour
  transform, so such normal maps stretched across the whole mesh. A transform
  shared with base colour is still baked into the UVs once.

### Added: opt-in Scene3D walking

- Add `scene.Walk` and `scene.NewWalkGround` for ground following, collider
  sliding, world bounds, slope and wading limits, sprint, and optional head bob.
- Support pointer lock, focused keyboard navigation, simultaneous touch movement
  and look, optional gamepads, and declarative camera reset buttons. Walking
  loads a separate chunk only for scenes with walk props; existing controls keep
  their behavior and browser defaults stay out of Go's JSON output.

### Added: desktop update prompt

- Add `App.OfferSignedUpdate` to check signed updates, prompt before opening
  allowlisted download pages, and avoid host-specific check/confirm/open code.
### Added: Scene3D material detail layers

- Add opt-in detail layers to standard materials and glTF models on WebGL2 and
  WebGPU, with world-space stochastic tiling, slope-selected layers, triplanar
  projection, distance fading, and adaptive quality controls. Existing materials
  retain their shaders and base maps.
- Add opt-in height haze, depth-occluded sun shafts, AgX tone mapping and stable film grain on both Scene3D GPU backends. Shafts and haze compose before bloom; adaptive quality reduces shaft samples before shedding atmosphere targets.

- Add optional drifting, physically lit clouds to Scene3D physical skies and ocean sky reflections on both GPU backends, with filtered noise and adaptive shedding.

- Add opt-in ocean geometry reflections on WebGL2 and WebGPU: bounded SSR, a reduced mirrored PBR fallback, an anisotropic sun path, and adaptive quality shedding.

### Added: desktop rotating log files

- Add `desktop/applog.Open` and `applog.Options` for hosts that need a standard
  rotating log file.
- Rotate before writes exceed the configured size, keeping the newest rotated
  files as `Name.1.log` through `Name.<Keep>.log`.
### Added: Azure Artifact Signing for desktop packages

- Add `gosx desktop package --sign-provider azure-artifact-signing` with
  SignTool or jsign, non-secret configuration, Authenticode verification, and
  signing metadata. Sign staged PE files, the uninstaller, and per-user Setup.
- Add `gosx desktop verify-signature`, a fake-tool CI packaging test, a gated
  Azure release signing check, and [desktop code-signing documentation](docs/desktop-code-signing.md).

### Added: desktop app template

- Add `examples/desktop-app`, a copyable desktop app: a WebView2 window with
  `BackgroundColor` and `GPU`, a sidecar engine process, native menus and file
  dialogs, a bound Go service called from the page, single instance, focus
  events, startup timings, and `ShowMessage` for startup errors. The page is
  responsive, so it works in narrow windows too.
### Added: desktop window placement

- Add `Options.InitialPlacement` and `App.WindowPlacement()` to restore normal
  bounds and maximized state across launches.
- Clamp restored bounds to the available monitor work areas; `Options.OnBeforeClose`
  provides the placement before the window is destroyed.
### Added: opt-in Scene3D mip bloom

- Set `scene.Bloom.Mode` to `"mip"` for soft-knee extraction, a bounded HDR
  input, and up to six filtered bloom levels on WebGL2 and WebGPU. Additive
  tent upsampling avoids the spaced blur copies around bright edges.
- Empty and unknown modes preserve the existing bloom output and wire shape.
  `Bloom.Scale` still controls prefilter resolution; resize and disposal free
  the full level chain.

### Added: desktop window handle, focus events, message box

- Add `App.Window()` and `Window.Handle()`, so hosts no longer find their
  own window by title to call Win32 APIs.
- Add `Options.OnFocusChanged(focused bool)`, fired from `WM_ACTIVATE` when
  focus changes. With `NativeBridge`, the page also receives a
  `gosx.window.focus` event with `{focused}`.
- Add `desktop.ShowMessage` (works before `New`) and `App.ShowMessage`
  (owned by the app window): info, warning, error, and question icons;
  OK, OK/Cancel, Yes/No, and Retry/Cancel buttons. The native bridge exposes
  it as `gosxDesktop.dialog.message`.
### Added: open ocean for Scene3D

- `Environment.Ocean` draws an open sea to the horizon on WebGPU and WebGL2:
  Gerstner swell, sky reflection with Fresnel, sun glint, crest scatter,
  whitecaps and horizon fade. An optional bathymetry heightmap adds shallow
  water over the terrain, shoaling, shore and rock foam, and a run-up surge.
  Capability `ocean`; the mount reports `data-gosx-scene3d-ocean`.

### Added: physical sky for Scene3D

- `Sky{Mode: "physical"}` draws an analytic daylight sky (Rayleigh and Mie
  scattering with a sun disk) on WebGPU and WebGL2. Set `SunDirection`
  (`scene.SunDirectionFromAngles` helps), `Turbidity`, `Rayleigh`,
  `MieCoefficient`, `MieDirectionalG` and `SunDiskRadius`; zero means the
  default. `Sky.PhysicalRadiance` evaluates the same model in Go, and
  `ibl.CubeFromRadiance` bakes it into IBL so reflections match the sky.
  Canvas2D gets gradient stops computed from the model. Capability
  `sky-physical`.


### Added: Scene3D rendering before models

- Add `scene.Props.RenderBeforeModels` to draw the first frame while model
  assets load. Sky, water, lights, and other scene nodes can render first;
  loaded models appear in a later render. Unset or false keeps the existing
  wait for models.
- Report the selected path in `data-gosx-scene3d-first-frame` as
  `before-models` or `after-models`. Disposing a scene while models load
  prevents late hydration from rendering it again.
### Fixed: tiling normal maps from glTF

- A `KHR_texture_transform` scale on `normalTexture` alone (a detail map that
  tiles while base colour spans the mesh) now reaches the WebGL2 and WebGPU
  shaders as `normalUVScale`. Before, the loader baked only the base colour
  transform, so such normal maps stretched across the whole mesh. A transform
  shared with base colour is still baked into the UVs once.

### Fixed and added: desktop single instance

- Fix: the single-instance mutex was `Global\gosx-<appID>`, shared by every
  Windows session, so a second user signed in to the same PC could not start
  the app. It is now `Local\gosx-<appID>` (one per session).
- Add `desktop.AcquireSingleInstance(appID)` and `desktop.InstanceLock`, so an
  app can reserve its ID at the top of `main`, before its own startup work,
  and `desktop.ForwardToFirstInstance(appID, args, workingDir)`, which hands a
  later launch to the running window (waiting up to 10 s for it to appear).
  `Options.SingleInstance` reuses a lock the process already holds.
- The running instance now restores its window if it is minimized, and the
  forwarding process grants it foreground rights (`AllowSetForegroundWindow`)
  so the window can come to the front.
### Added: desktop sidecar processes

- Add `desktop/sidecar`: `sidecar.Start` runs a helper process (a local game
  server, an audio engine) without a console window, copies its output to a
  writer, and returns once a stdout line matches `ReadyLine` (the first
  submatch, such as a listen address, is returned by `Ready`) or `ReadyURL`
  answers. On Windows the process starts suspended, joins a Job Object, and
  then resumes, so it and anything it starts end when the app exits or
  crashes. On Linux a crashed app's sidecar gets SIGKILL, but processes the
  sidecar started do not (no unprivileged Job Object equivalent). `Stop` sends SIGTERM first on Unix, then kills the job or
  process group after the grace period, including children that ignored
  SIGTERM after the main process exited. On Unix, children left behind when
  the sidecar exits on its own are killed too, as the Job Object does on
  Windows.
### Added: desktop permission requests

- Add `Options.OnPermissionRequested`. It receives each browser permission
  request (kind, origin, and whether a user gesture started it) and returns
  `PermissionAllow`, `PermissionDeny`, or `PermissionAsk` (WebView2's own
  prompt, the behavior without a handler). WebView2 reports Web MIDI requests,
  including `requestMIDIAccess({sysex: false})`, as `PermissionMIDISysex`;
  before this, a desktop app's Web MIDI request waited on a prompt.

### Fixed: desktop WebView calls from goroutines

- `App.Navigate`, `SetHTML`, `Reload`, `PostMessage`, `ExecuteScript`,
  `OpenDevTools`, `PrependBootstrapScript`, and `Serve` now run on the window
  thread when called from another goroutine. WebView2 rejects calls from
  other threads with HRESULT 0x802A000C, so, for example, a host that
  reloaded the page or pushed an event from a background goroutine failed
  silently. Calls made on the window thread still run directly. If the
  window thread cannot be woken, the call returns an error instead of running
  off-thread. Bursts of calls post one wake message. After the window closes
  and the WebView is released, calls that need a live WebView (`Reload`,
  `PostMessage`, `ExecuteScript`, `OpenDevTools`) return "webview not ready";
  `Navigate`, `SetHTML`, `PrependBootstrapScript`, and `Serve` store their
  value and return nil.
### Added: WebView2 GPU selection; fixed: operator browser arguments were dropped

- Add `Options.GPU` (`GPUPreferenceHighPerformance`, `GPUPreferenceLowPower`,
  or one adapter by `AdapterLUID`) and `desktop.GPUAdapters()`, which lists the
  hardware DXGI adapters and their LUIDs. `gosx desktop --gpu` sets the
  preference.
- Fix: a desktop app that set `AdditionalBrowserArguments` replaced any
  `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` value already in the environment,
  so operator and test overrides (for example a GPU adapter) were ignored.
  The app's switches now come first and the operator's value last; an
  operator GPU switch replaces the app's GPU switch.
- `Options.MuteAudio` now also passes `--mute-audio`, which silences Web
  Audio as well as media elements.
### Added: desktop startup timeline, navigation event, and background color

- Add `App.StartupTimeline()`, which reports when the window was created and
  shown, when the WebView2 environment and controller were ready, and when the
  first navigation finished, measured from `desktop.New`.
- Add `Options.OnNavigationCompleted` (navigation ID, success, and WebView2
  web error status).
- Add `Options.BackgroundColor` (`#RGB` or `#RRGGBB`). It paints the native
  window before WebView2 covers it, removing the white frame a dark app showed
  for the first 200-450 ms, and sets the WebView2 controller's default
  background.

### Added: signed direct-download update checks

- Add `App.CheckSignedUpdate` for the `latest.json` feed produced by
  `gosx desktop package`. It verifies the detached Ed25519 signature, matches
  the app and channel, and returns newer-version notes and a download page.
- Persist check attempts in an app-selected state file and skip checks when
  disabled, before startup completes, while offline, or within 24 hours of the
  previous attempt. This path only notifies; players reinstall Setup to
  upgrade. The existing `App.UpdateCheck()` / `App.UpdateApply()` MSIX feed
  behavior is unchanged.

### Added: per-user Windows desktop installer and packager

- Add `gosx desktop package` to build a GUI Setup executable, a portable ZIP,
  per-file SHA-256 manifest, direct-download update manifest and package
  metadata from Linux without cgo or a third-party installer toolchain.
- Setup verifies its payload before extraction, stages upgrades beside the
  current install, creates a per-user Start menu shortcut and HKCU Uninstall
  entry, and preserves the old version if extraction fails. The uninstaller
  asks before deleting the app-selected data directory; it keeps player data
  by default. Setup refuses to replace non-empty folders without a matching
  app ID record, and each packaged uninstaller only removes its matching
  install folder outside protected roots.
- The packager downloads Microsoft's Evergreen WebView2 bootstrapper when no
  local path is configured and records the downloaded file's SHA-256. Code
  signing remains a command-template step and unsigned builds say so in
  `package-metadata.json`.
- Add `desktop.Options.MuteAudio` and `gosx desktop --mute-audio` for Windows
  smoke apps that should mute HTML audio and video.

### Added: Windows WebView2 shipping controls

- `WebView2RuntimeVersion` reports the selected Evergreen or Fixed Version
  runtime. `ErrWebView2LoaderUnavailable` and
  `ErrWebView2RuntimeUnavailable` distinguish missing dependencies while
  preserving `errors.Is(err, ErrWebView2Unavailable)`.
- `Options.BrowserExecutableFolder` selects a Fixed Version runtime.
  `Options.AdditionalBrowserArguments` sets the documented
  `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` variable before environment
  creation. WebView2 environment variables are process-wide and apply to every
  WebView2 environment in the process.
- Production mode disables browser accelerator keys, zoom controls, and the
  status bar; Debug mode keeps them enabled. `Options.OnProcessFailed` reports
  WebView2 failure kinds, and `App.Reload` lets the app choose a recovery.
- HTML `requestFullscreen()` switches the window to borderless fullscreen on
  its monitor and restores the earlier window state when fullscreen ends.
  The executable's first icon resource supplies the window's large and small
  icons when one is present.
### Fixed: Windows WebView2 shuts down before the desktop app closes

- Retain the environment and controller references returned to asynchronous
  WebView2 callbacks, then release each owned reference during failure cleanup
  or normal window teardown. Keep event handlers alive for their registered
  lifetime and unregister them before closing the controller.
- The Go COM handlers now accept only `IUnknown` and their own WebView2 handler
  interface IDs. Unsupported queries clear the output pointer and return
  `E_NOINTERFACE`.
- Add `make test-desktop-windows-smoke` for a WSL-to-Windows runtime check of
  WebGL2, `chrome.webview`, the native bridge, WebView2 process lifetime, and
  clean window shutdown.

### Added: GPU-driven instancing for the WebGPU renderer

- `scene.Props.GPUDriven` hands every opaque `InstancedMesh` without an
  authored cull kernel to one GPU-driven host. One compute dispatch per view
  culls every instance (camera, and each shadow light), and each mesh draws
  with one indirect draw that pulls its instance record from a storage
  buffer. Per-instance colors now survive GPU culling.
- `GPUDriven.Occlusion` adds two-phase hierarchical-Z occlusion culling.
  The cull and Hi-Z kernels are authored once in Elio and embedded as WGSL.
- The mode changes no pixels. WebGL, Canvas and headless rendering ignore it.
  The mount publishes `data-gosx-scene3d-webgpu-gpu-driven-*` telemetry, and
  the Scene3D Bench gains `gpu-driven` and `instanced-classic` workloads.

### Fixed: instanced meshes no longer allocate GPU state every frame

- The render bundle hands the WebGPU renderer a fresh copy of each instanced
  mesh every frame. The renderer cached its uniform buffer and bind group on
  that copy, so it created both again every frame and never replayed its
  render bundle. The cache is now keyed by mesh id.

## v0.57.1 (2026-09-24)

### Fixed: computed-pose morph priors and stale WebGPU output buffers

- Computed-pose morphing now publishes the correct source arrays before
  each blend, and reuses the existing morph record instead of replacing it
  on every event.
- The WebGPU renderer no longer reuses output buffers that belong to a
  destroyed device, so a scene with computed morphs keeps a valid render
  cache after a device change.

### Fixed: WebGPU point-sprite flat interpolation

- Mark the point-sprite `color`, `fogFactor`, `alpha`, and `pointSize`
  varyings `@interpolate(flat)` in the WebGPU shader source. Perspective
  interpolation of these per-point values produced wrong colors and sizes
  at the fragment stage; `pointCoord` still interpolates normally.

### Added: custom per-vertex float BufferAttributes for Selena shaders

- Authored Selena shaders can now declare named custom BufferAttributes on
  scene geometry. The Go scene package validates each stream's name, item
  size, length, and values, and fails closed on any malformed stream
  instead of drawing a partial mesh.
- Both the WebGL2 and WebGPU Selena paths bind the validated streams. A
  Selena material with an effectively identity model matrix can now reach
  the retained draw path; other custom-shader materials keep the existing
  world-baked fallback.
- A stream named `__proto__` survives normalization: custom attribute
  names route through a null-prototype map instead of a plain object.

### Added: opt-in hub permessage-deflate compression

- Add `Hub.EnableCompression` to negotiate permessage-deflate (RFC 7692) on
  WebSocket upgrade, and a matching client-side `Options.EnableCompression`
  for the native transport. Compression stays off by default, since it
  trades CPU time for bandwidth on every message.
- Add `Hub.CompressionLevel` to select the flate level from -2
  (HuffmanOnly) to 9 (BestCompression). An out-of-range value falls back to
  the default level and logs a warning instead of failing the connection.

### Added: perspective spot-light shadows

- WebGL2 and WebGPU now render and sample one perspective shadow map per
  valid shadow-casting spot light. Both backends share two deterministic
  authored-order shadow-light slots with directional lights.
- Shadow projection validation fails closed for a non-finite input, a zero
  direction, a half-angle at or above pi/2, or an ill-conditioned
  projection, instead of producing an incorrect shadow.

### Fixed: glTF material shading parity between WebGL2 and WebGPU

- `metallicFactor` and `roughnessFactor` now default to the glTF spec
  value of 1.0, not 0.0. The old default turned every asset that omitted
  these factors into plastic.
- `emissiveFactor` carries through as a color, not a scalar tinted by
  albedo, so a red-only emissive on a blue surface glows red.
- `normalTexture.scale` and `occlusionTexture.strength` now reach both
  renderers; previously both fields were ignored.
- The environment equirect map now decodes as sRGB instead of linear,
  removing an ambient light level that was about 2.7 times too bright.
- WebGL2 samples the environment map by mip level for diffuse and specular
  reflection, so rough surfaces blur into the environment.
- Exposure now applies exactly once. The WebGL2 shader previously applied
  exposure again inside an active tone-mapping post-processing pass.
- Add an opt-in rim-light term (`rimColor`, `rimPower`, `rimStrength`) to
  `StandardMaterial`, off by default, on both renderers.

### Added: adaptive vsync-divisor frame pacing

- Add the `FramePacing` prop to `scene.Props`, with the recognized value
  `"vsync-divisor"`. An empty or unknown value keeps the existing
  fixed-interval pacing, so current scenes render unchanged.
- A scene with `FramePacing: "vsync-divisor"` renders on every k-th display
  tick instead of a millisecond threshold, so the paced rate is an exact
  fraction of the display refresh rate. A fixed millisecond cap cannot
  divide every refresh rate evenly; on a 100 Hz display, a 50 fps cap
  produced an uneven 40 to 48 fps.
- The governor picks an integer divisor from 1 to 4 from an estimated
  render cost, and commits a new divisor only after a stable streak of 12
  ticks, so the paced rate does not flap at a divisor boundary.
- `MaxFrameRate`, `MaxFPS`, and `FrameIntervalMS` still bound the paced
  rate from above; an authored cap raises the divisor when it needs a
  larger one.

## v0.57.0 (2026-09-23)

### Breaking: turboquant v0.2.1 changes stored vector output; pre-upgrade values fail closed

- Upgrade `m31labs.dev/turboquant` from v0.2.0 to v0.2.1 and move its import
  path from `github.com/odvcencio/turboquant` to `m31labs.dev/turboquant`.
  Version 0.2.1 changes `NewWithSeed`'s default rotation from one
  Walsh-Hadamard round to three, fixing a codebook defect at dimension 1024
  and above. The same seed now produces different quantizer output.
- `crdt.VectorValue` now tags every packed payload with the
  `vectorQuantFormatV1` format marker. `Value.Vector()` checks that tag and
  the tagged payload's exact expected length before it decodes, and fails
  closed to `nil` for a payload that predates the tag, or otherwise does not
  match, instead of returning a silently wrong vector.
- A vector value persisted in a `crdt.Doc` snapshot or a
  `workspace.Workspace.Save` output before this upgrade has no in-place
  migration. After upgrading past this release, re-embed and re-write each
  such value (`WriteVector`) from its original source; do not resume it from
  the stored snapshot.

### Added: opt-in scroll camera cadence and a renderer-owned camera-proximity signal

- Add `ScrollFrameRate` to `scene.Props`. A scene keeps a low idle
  `MaxFrameRate` and raises the cadence only while scroll input is active.
  A zero value keeps the authored idle cadence, so existing scenes do not
  change.
- Add a renderer-owned `cameraProximity` reserved auto-uniform: the clamped,
  smoothed scroll progress in `[0,1]`, or `0` with no scroll range. Both the
  WebGL and WebGPU paths resolve it before material values and custom
  uniforms, so an authored `param cameraProximity` cannot shadow it.

### Documentation: retroactively record a prior breaking change

- Record in this changelog, next to where it belongs by version, that
  `server.NavigationScript` and `server.NavigationScriptWithNonce` were
  removed in favor of `app.EnableNavigation`, and that
  `ManagedScriptOptions.Load` and its fetch/eval loading mode were removed.
  The code change shipped in an earlier release; this entry closes the gap
  in its documentation. Compose the document shell through
  `server.HTMLDocument(*server.DocumentContext)`, which threads the CSP
  nonce through navigation, inline helpers, and managed scripts.

## v0.56.10 (2026-09-22)

### Added: retained Scene3D pose frames

- Go/WASM clients can send versioned binary transform and animation frames to mounted InstancedGLBMesh batches. Stable actor membership updates the retained renderer directly, bypassing the JSON actor declaration and Scene3D command planner on those frames.
- Membership and appearance changes still use ordered typed scene commands. A bounded latest-frame queue carries pending membership declarations forward, reports rejection and supersession through telemetry, and never blocks the animation-frame callback.

### Added: versioned browser runtime release bundle

- Governed releases now publish the complete browser runtime alongside CLI binaries, including all WASM variants, generated JavaScript chunks, compression sidecars, a per-file manifest, and exact tag/commit provenance. The release verifies the bundle and includes its digest in checksums.txt so applications can install an immutable runtime without recompiling TinyGo.

## v0.56.9 (2026-09-21)

### Improved: build world-mesh attributes in typed storage

- World-baked positions, colors, normals, UVs, and tangents are written directly into capacity-managed `Float32Array` builders instead of boxed JavaScript arrays.
- Completed render bundles retain exact-length owned attribute arrays, with indexed geometry, cache reuse, wire rendering, and picking behavior unchanged.

## v0.56.8 (2026-09-20)

### Improved: reuse stable authored-shader fallback geometry

- Stable, immutable authored-shader fallback meshes reuse their world-baked geometry instead of transforming the same positions, normals, UVs, and tangents every frame.
- Geometry, transform, parent-transform, shader, material, animation, and time-dependent changes invalidate or bypass the cache, while bounded weak ownership avoids retaining removed scene objects.

## v0.56.7 (2026-09-20)

### Improved: lower fallback mesh allocation pressure

- World-baked fallback meshes reuse invocation-local normal, UV, tangent, and normalization scratch values instead of allocating equivalent objects for every vertex.
- Existing allocating helper APIs retain their fresh-object behavior, while independent output tests cover indexed geometry, mirrored and nonuniform transforms, degenerate or incomplete attributes, and cross-mesh isolation.

## v0.56.6 (2026-09-20)

### Fixed: bounded rigid InstancedGLB membership updates

- Variable-membership rigid InstancedGLB batches stage only new members while preserving the wrappers, immutable geometry, materials, and poses of surviving instances.
- Additions, removals, and survivor transforms commit only after full validation. Changed materials, texture scopes, static declarations, animation or lifecycle ownership, and unsupported geometry retain the established full-hydration path.
- Explicit shared-appearance batches avoid repeated per-instance appearance planning, while immutable rigid vertex streams keep a bounded 48 MiB idle residency window for wave-style churn.

## v0.56.5 (2026-09-19)

### Added: efficient animated crowds and instanced Selena materials

- Instanced GLB batches retain one immutable geometry set while actors carry independent IDs, transforms, animation clips, clocks, material overrides, bounds, and shadow state. Compact instance-only updates reuse hydrated assets and renderer resources with bounded residency.
- The WebGL renderer shares skinned pose atlases across color and depth draws, keeps per-renderer GPU caches isolated, and conservatively bounds animated actors under affine transforms.
- Compiled Selena material payloads now survive typed lowering, shader-library hoisting, browser inflation, normalization, and hydration for `InstancedGLBMesh` batches, including skinned variants. Generic custom-material skinning behavior is unchanged.

### Fixed: Scene3D startup, cache, texture, and hub lifecycle safety

- Initial WebGL shader programs can compile in parallel with GLB hydration without crossing context or mount ownership boundaries; cancellation, replacement, link failure, and renderer fallback release every owned resource once.
- Material profiles, authored-program keys, texture digests, embedded GLB image URLs, and HTML surface textures reuse stable identities while still invalidating on relevant source, uniform declaration, alpha-mask, unlit, and appearance changes.
- Hub disconnect and slow-writer paths no longer let a stalled client block shared broadcast progress.

## v0.56.4 (2026-09-13)

### Fixed: bounded concurrent cold file-route compilation

- Allocation-heavy cold GSX compiles share one process-wide slot; concurrent requests for identical content reuse the first completed program instead of independently parsing and compiling it.
- Content-cache hits bypass the cold-compile lock. Waiting requests recheck the content cache before compiling, reducing transient memory pressure during cold starts and simultaneous page loads.
- Added an eight-caller cold-compilation regression proving that every caller receives the same completed program.

## v0.56.3 (2026-09-10)

### Fixed: ambiguous action return targets fail closed

- Managed action redirects now reject malformed, cross-origin, encoded leading double-slash, and invalid UTF-8 return targets before navigation.
- Valid same-origin root-relative paths retain their query and fragment components, so post-action flows remain precise without opening an external redirect path.

## v0.56.2 (2026-09-09)

### Changed: managed region polling and regenerated bundles

- Periodic regions continue refreshing when their retained, non-editable root holds GoSX-managed hash-navigation focus; this fixes indefinitely paused updates after section redirects.
- Focused descendants, editable/native-control roots, active pointers, hidden documents, and in-flight navigation still defer polling.
- Checked-in runtime bundles and their generated compressed/map siblings were regenerated from the current source so published assets match the release.

## v0.56.1 (2026-09-09)

### Fixed: edge scrolling for fixed-target transfers

- Declarative transfer gestures now scroll the nearest scrollable ancestor or document viewport while a pointer or touch is held near an edge, re-testing live targets at the held coordinates after each scroll increment.
- Edge scrolling uses deterministic instant increments even when smooth scroll CSS is active and cleans up on release, cancellation, lost pointer capture, Escape, and navigation; no optimistic DOM relocation occurs.

## v0.56.0 (2026-09-08)

### Added: fixed-target transfer gestures

- `data-gosx-transfer` roots declare stable source and destination identities, optional source-specific eligibility, context fields, and a same-origin managed POST action for fixed-slot assignments.
- Pointer, touch, and keyboard pickup/commit are supported with Space/Enter, arrow keys, Tab/Shift+Tab, and Escape. Touch handling is scoped to the source handle so surrounding board and list surfaces retain native scrolling.
- Transfer submissions carry CSRF and context fields without optimistic DOM relocation. Authoritative action results, server rejection, unknown transport failures, and region replacement all clear pending gesture state and leave the rendered assignment under server control.

### Added: perspective spot-light shadows

- WebGL2 and WebGPU now render and sample one perspective shadow map for a valid shadow-casting spot light. Directional and spot lights share two deterministic authored-order shadow-light slots; invalid spot projections fail closed before consuming a slot.
- Typed SceneIR, canonical IR validation and identity, command diffs, and live planner signatures preserve every spot-shadow field. A shadowed spot cone must have a finite half-angle below pi/2 and may request at most one shadow map.
- Spot shadow targets are retired when lights disappear or become invalid, and are released again during renderer disposal or GPU loss. Receiver shaders reject fragments behind the light or outside the full projected clip volume before sampling.
- WebGPU keeps each shadow light's base and retained-caster matrices in separate aligned buffer regions through frame submission, including mixed directional/spot pairs.
- Alpha cutoff remains a visible-surface feature: the shared depth-only shadow passes cast the mesh's closed silhouette rather than a texture-cutout silhouette. Point-light shadows remain unsupported.

### Added: server-first Polar hosted checkout

- `polarui.CheckoutForm` renders a zero-runtime native POST with only a bounded opaque offer ID and GoSX-compatible CSRF token. Root-relative action validation fails closed to a disabled non-form fallback.
- `polaradapter` resolves the offer to typed server-owned product, customer, locale, billing, and callback inputs, then calls Polar's fixed production or sandbox Checkout API with a private OAT and returns an empty no-store 303.
- Provider calls and responses are time/size bounded; redirects are disabled; callback URLs derive only from configured `PublicOrigin`; returned checkout URLs require an exact configured HTTPS origin; provider bodies, client secrets, and diagnostics are neither retained nor exposed.
- This slice intentionally adds no browser runtime, embedded checkout, or webhook handler. Payment fulfillment remains authoritative only after a separately verified Polar webhook or server check.

### Added: consumer-backed image art direction

- `server.ImageProps.Sources` accepts ordered `server.ImageSource` entries with `srcset`, `media`, `sizes`, `type`, and optional positive `width`/`height`. A non-empty source list opts the existing fallback `<img>` into native `<picture>` markup; source order is preserved because the browser's first matching source wins, while per-source dimensions reserve the correct box for crops with a different aspect ratio.
- `server.ImageProps.PictureAttrs` applies a distinct `gosx.AttrList` to the `<picture>` wrapper. Existing variadic attributes remain on the fallback `<img>`, and wrapper attributes alone do not create a wrapper. The file-routed `<Image>` builtin maps `pictureAttrs={...}` from an `AttrList` or a deterministically ordered string-keyed map and consumes the prop instead of leaking it onto the image.
- The file-routed `<Image>` builtin accepts the source contract through `sources={...}`. Authored art-direction sources precede any generic format source generated from the build manifest, so a media-specific crop cannot be shadowed by an unconditional WebP source.
- Source candidates remain author-owned: GoSX escapes them into HTML but does not fetch, cache, or rewrite remote media, and no client JavaScript is added. This slice follows the real Muddy Noni storefront layout that already had to hand-author mobile `<source media>` candidates.

### Added: strict pure-view composition inside islands

- A `//gosx:island` component may call same-file strict pure-view components. The compiler inlines each invocation into the parent island program, including direct typed scalar props, caller children, and named slots; the browser still hydrates one root with one VM and no component-call opcode.
- The boundary fails closed for nested islands, engines, legacy or imported callees, callee-owned reactive behavior, handler-valued props, nested/slice props, spreads, cycles, more than 32 component frames, and programs beyond the VM's 65,535-node/expression limits.
- Root island call-site children and slots now fail explicitly instead of being omitted from the per-component `.gxi` program. Put a slot-bearing pure-view component inside the island instead.

### Changed: Stripe integrations are server-first and secret-safe

- `stripeui.HostedCheckoutForm` is now the default Checkout path: a native POST to an app-owned same-origin endpoint, followed by the app's server-side Stripe API call and 303 redirect. It requires no Stripe.js or GoSX client runtime.
- Elements, embedded Checkout, and custom Checkout now use GoSX runtime surfaces and a fixed `SessionAction`. The shared scoped transport owns same-origin enforcement, CSRF headers, cancellation, and disposal; query-bearing and external action targets fail closed.
- Stripe.js is always loaded directly from `js.stripe.com`. The bridge emits only bounded `ready`, `status`, `complete`, and `error` UX events; webhook/server state remains authoritative.
- The pre-1.0 `ClientSecret`, `FetchRequest`, arbitrary request headers/body, raw provider event forwarding, custom Stripe.js URL, and ambient lifecycle-wrapper APIs were removed. See `docs/stripe.md` for migration examples.
- Managed Stripe scripts now register through the nonce-aware page runtime after bootstrap, repeated `Require`/bridge execution is idempotent, Elements confirmation binds only an explicit accessible button, and every serialized provider option is a typed allowlisted field rather than an arbitrary map.

## v0.55.2 (2026-09-04)

### Fixed: comments inside GSX markup compile away
- A `//` line inside GSX element children now compiles away, instead of rendering as page text. Text with `//` after other content on a line, and URLs, stay untouched.
- `{/* a comment */}` and `{// a comment}` now compile away too, instead of failing to parse.
- A `//` line inside `<script>`, `<style>`, `<pre>`, or `<textarea>` still renders verbatim; none of this applies inside an attribute value.

## v0.55.1 (2026-09-02)

### Fixed: responsive Scene3D canvases honor fill-height layout bounds

- `fillHeight` scenes now derive their responsive height from the mount's layout box instead of feeding the canvas's stale intrinsic aspect ratio back into each resize pass.
- Grid- and flex-bound Scene3D canvases remain inside their viewport during initial hydration and soft navigation instead of growing beneath adjacent panels or docks.

## v0.55.0 (2026-09-02)

### Changed: soft navigation preserves the interactive page shell

- Managed navigation now reconciles safe body elements in place instead of deleting and cloning the complete body. Unique `id` and `data-gosx-key` elements retain identity across sibling moves; compatible unkeyed wrappers reconcile positionally so keyed panels and forms nested under the page shell remain stable.
- Incoming server attributes and content still apply. Dirty or focused stable controls retain their live value, selection, and focus, while untouched controls adopt the new server value. Runtime-owned islands, non-reused engines, runtime surfaces, scripts, media, and opaque custom elements are replaced through their existing dispose/bootstrap lifecycle.
- With `app.EnableNavigation()`, safe same-origin anchors, GET forms, and same-origin GoSX `POST .../__actions/<name>` forms are managed automatically. Add `data-gosx-native` to a link or form to require native browser navigation/submission. Existing `data-gosx-link`, `data-gosx-form`, and `data-gosx-managed` contracts remain compatible.
- Scene3D reuse decisions may now complete asynchronously before page disposal, allowing a compatible changed scene to apply a command diff while retaining its live mount and canvas. A stale navigation re-checks supersession after that decision and cannot dispose a newer page.

### Changed: procedural Scene3D meshes stay on the retained fast path

- Procedural solid geometry now carries complete finite tangent frames, so normal-mapped PBR materials do not require a later repair pass.
- Static, finite procedural meshes with safe positive transforms remain in retained WebGL and WebGPU shadow passes. Dynamic, reflected, skinned, morphed, water, wireframe, and custom-shader cases keep their conservative world-baked fallback.

### Changed: bundle budgets govern meaningful growth

- Generated-runtime size targets are reviewed baselines with bounded warning and failure bands instead of byte-perfect tripwires. Compression noise stays quiet while dependency-sized regressions still fail.
- CI route payloads use rounded product ceilings, and the checked-in default budget now has a production-loader contract test covering every profile, route, assertion, and configured metric.

## v0.54.2 (2026-09-02)

### Fixed: selected PBR meshes keep their authored solid finish
- Selecting an ordinary solid mesh now applies a restrained emissive lift instead of drawing every triangle edge as a yellow overlay. High-segment cylinders and spheres therefore keep their material surface instead of exposing cap fans and tessellation as a wire cage.
- Explicit `outlineColor` / positive `outlineWidth` authoring and explicit `wireframe: true` continue to use the generated-edge path.
- Custom non-Selena shaders retain their historical edge fallback, while Selena materials continue to own their selection treatment without generated topology lines.

## v0.54.1 (2026-09-02)

### Fixed: typed standard materials render as solid PBR surfaces by default
- `scene.StandardMaterial` now lowers an omitted `Wireframe` value as an explicit `false`, so untextured spheres, cylinders, boxes, and other typed PBR primitives generate filled triangle geometry instead of silently falling back to edge-only rendering.
- `Wireframe: scene.Bool(true)` remains an explicit opt-in, and raw hand-authored SceneIR that omits `wireframe` keeps its historical compatibility behavior.
- Typed SceneIR and `LegacyProps` now carry the same solid-default contract across ordinary meshes, models, and instanced meshes without changing other material kinds.

## v0.54.0 (2026-08-31)

### Added: selective runtime asset emission
- `gosx.config.json` accepts a `build.runtime` object with two fields. `sourceMaps` (default true) gates every `.js.map` sidecar copy. `exclude` names asset roles that the build must not emit.
- Valid roles: `islands`, `engines`, `hubs`, `controllers`, `textlayout`, `scene3d`, `video`, `payments`, `relay`. An unknown, blank, or duplicate role fails the build with a clear error.
- An excluded asset is never read, never written, and never appears in `build.json`, so the renderer emits no tag and no preload hint for it. The core loader chain and the WASM artifacts are not excludable.
- A server-rendered application that excludes `scene3d`, `video`, `payments`, `relay`, and `textlayout` and disables source maps writes about 14 MB less per build.
- With no `build.runtime` block, emission is byte-identical to v0.53.10.

### Changed
- `buildmanifest` optional runtime-asset fields use `omitzero`, so an absent asset is absent from `build.json` instead of an empty object.
- This release also carries the scene3d and CI maintenance commits that landed on `main` after v0.53.10.

## v0.53.10 (2026-08-29)

### Added: live binds that need no fetch, attributes and classes, and regions that grow
- `data-gosx-live-bind-attr` sets a named attribute from a bind key; `data-gosx-live-bind-class` toggles a named class from a boolean. An attribute bind passes a POSITIVE allowlist: never an `on*` handler, `style`, `srcdoc`, a script or data URL, or a runtime `data-gosx-*` attribute other than `data-gosx-countdown` (refused on a node that also declares `data-gosx-countdown-then`). `hidden` and `disabled` toggle by attribute presence, not by writing the text `"true"`/`"false"`.
- `data-gosx-live-mode="event"` applies a hub event's object payload to `data-gosx-live-bind` keys without a fetch; `data-gosx-live-src` is optional in that mode.
- `data-gosx-region-mode="append|prepend"` inserts a fetched fragment beside existing children; `data-gosx-region-key` drops duplicates; `data-gosx-region-cursor` fills `{cursor}` in the URL.
- A countdown re-reads a changed `data-gosx-countdown`; `window.__gosx.countdown.retarget(root)` restarts the shared timer after an expiry.
- `data-gosx-cue-toggle` and `window.__gosx.cues` mute every countdown and watcher cue; the state persists under `gosx:cues:muted`; `gosx:cue:muted` announces a change.

### Changed: hub reconnect uses exponential backoff
- 500 ms to 15 s with 25 percent jitter, reset on a successful open.

## v0.53.9 (2026-08-29)

### Fixed: countdowns, watchers, and filters keep working after a region swap

- A `data-gosx-countdown`, `data-gosx-watch`, or `data-gosx-filter`
  element swapped in by a `data-gosx-region` refresh now registers
  correctly. The navigation runtime re-scans the document on
  `gosx:region:after`, the event a region already dispatches after every
  successful swap.
- The shared countdown interval keeps its own phase across a rescan
  instead of being torn down and recreated, so two region swaps under
  1000ms apart no longer freeze every countdown on the page.
- A title flash (`data-gosx-watch-effect="title"`) keeps its current
  on/off phase across a rescan, and `data-gosx-filter-announce` never
  re-announces an unchanged "N of M shown" count on a rescan. A real page
  navigation still announces exactly as before.
- The rescan never restarts periodic revalidation, the heartbeat ping, or
  a live region's own connection; those keep their own independent timer
  or connection across every swap.

### Changed: the declarative heartbeat pings while hidden, at a slower marked rate

- `data-gosx-heartbeat` no longer pauses entirely while the document is
  hidden. A hidden document used to produce the same silence
  as a closed browser. A server that acted on that silence — for example
  by shortening a timer or marking a player absent — could not tell a
  backgrounded tab from a departed visitor.
- The runtime now keeps pinging while hidden, on a separate, slower
  interval: `data-gosx-heartbeat-hidden-interval`. This attribute uses
  the same whole-second or whole-minute grammar as
  `data-gosx-heartbeat-interval`. It is optional and defaults to 60s.
- Every ping the hidden interval starts carries one request header:
  `X-GoSX-Heartbeat-Visibility: hidden`. A ping the visible interval
  starts carries no such header. A server that ignores the header keeps
  seeing the same pings, at the same pace, while a tab stays visible.
- A tab that returns to visible switches back to the normal interval at
  once. It does not wait out the remaining time on the hidden interval.
- Each ping's marker reflects the document's real visibility state at
  the moment the ping fires. It does not depend on which of the two
  timers the runtime believes started it. A background tab's timers are
  already throttled by the browser, often to about once a minute, so a
  tick can land after visibility already changed.
- This removes the earlier "one immediate catch-up ping on visibility
  return" behavior. That behavior compensated for a heartbeat that
  stopped while hidden. The heartbeat no longer stops, so no gap remains
  to catch up on.

## v0.53.8 (2026-08-24)

### Added: strict bundle boundary and safe staged artifacts

- Production, offline, static, and image stages now consume a freshly staged
  dist/ tree rather than copying source roots directly.
- gosx.config.json accepts strict build.bundle allowances for immutable
  app/ or content/ data, exact anonymous public/ files, and exclusions.
  Secrets, symlinks, special files, and mutable database/state sidecars are
  denied by default and cannot be smuggled through exclusions.
- Existing mutable application state should live outside app/, content/, and
  public/; configure an explicit runtime volume or external state path instead
  of placing it in a deployable bundle.

## v0.53.7 (2026-08-23)

### Added: opt-in action redirects can return to the submitted page

- `action.Context.RedirectBackWithMessage` selects the already-sanitized
  `__gosx_return_to` target when present, otherwise a sanitized root-relative
  fallback, while carrying the same completion message through native
  POST-redirect-GET and managed JSON responses. Query strings and fragments are
  preserved, and invalid or empty targets resolve to the safe root path `/`.
- The reserved return-target field remains private: it is removed before
  application handlers observe `Context.FormData` and before values are
  flashed or emitted in managed JSON.

### Fixed: action redirect output is fail-closed

- Explicit `Result.Redirect` values now pass through the same root-relative
  sanitizer before native `Location` headers and managed JSON are emitted.
  Unsafe non-empty redirects deterministically resolve to `/`, preventing an
  open redirect while preserving valid explicit destinations.

## v0.53.6 (2026-08-23)

### Fixed: relocated production bundles load their own app files

- Generated Go server binaries now use `-trimpath`, so moving a production bundle away from its source checkout does not leave runtime file loading pointed at the build machine.
- End-to-end coverage proves page and sibling-fragment rendering after relocation, and the component-rendering docs clarify structural props compatibility.

## v0.53.5 (2026-08-23)

### Fixed: layout data contracts follow every real render context

- Strict checking now validates a layout's `data.*` reads against the literal
  keys returned by the descendant page loader that actually renders through
  that layout. Nested layouts remain scoped to their own route subtree, and a
  layout's loader cannot accidentally satisfy its own descendant contract.
- Error and not-found views are checked with their real layout chains and
  route patterns, including scoped, nested, per-page, `.gsx`, and `.html`
  variants. Diagnostics are deterministic and deduplicated by source, route,
  and render kind.
- Layouts that author a `Bindings` expression deliberately abstain from this
  static contract because the binding may replace the inherited page data at
  runtime. Direct page data checks keep their existing behavior.

## v0.53.4 (2026-08-23)

### Added: native actions can preserve an exact same-origin return target

- `action.ReturnTargetField` exposes the reserved `__gosx_return_to` form
  field for progressively enhanced mutations that should return to a specific
  path, query, and fragment. The server accepts only a root-relative,
  same-origin target, removes the private field before application handlers or
  feedback can observe it, and uses it ahead of a safe same-site referrer or
  the action route fallback. Explicit handler redirects remain authoritative.

### Fixed: managed navigation preserves and applies URL fragments

- Authored fragments now survive fetch responses whose `Response.url` omits
  them, including same-origin HTTP redirects that change the path or query.
- Same-document fragment changes update history, focus, and scroll without a
  redundant page fetch. Redirect-backed managed actions invalidate the target
  page cache and scroll to their destination fragment instead of retaining the
  outgoing scroll position.

## v0.53.3 (2026-08-23)

### Fixed: typed legacy `<Each>` preserves dynamic selector boundaries

- The v0.53.2 selector guard incorrectly continued static field resolution
  through map, interface, and `any` projections, treating valid legacy dynamic
  keys as Go struct selectors and rejecting those views before rendering.
- Resolution now stops at the dynamic boundary and keeps the projected selector
  path opaque. Known struct hops before that boundary and real struct-backed
  item fields remain strict. Focused lowering and strict-check coverage plus an
  actual Gridiron Draft Room production build verify the corrected contract.

## v0.53.2 (2026-08-23)

### Fixed: typed legacy `<Each>` selectors honor strict field visibility

- Legacy `<Each>` loops whose collection is statically resolvable to a declared
  struct slice now validate item selectors against the same visible-field rules
  as strict components. Go-invisible lowercase and snake-case selectors are
  diagnosed before runtime instead of being silently lost by reflective
  rendering. This covers expressions and attributes, including default `item`
  bindings and nested loops.
- Slice-preserving `.filter(...)` receivers are peeled structurally, so the
  collection schema remains authoritative even when a predicate references
  multiple roots or uses comments and spacing. Unresolved expressions,
  map-like transforms, pointer-backed collections, custom `<Each>` components,
  and other dynamic legacy shapes retain their existing runtime contract.

## v0.53.1 (2026-08-22)

### Fixed: declarative regions retain the last good DOM on HTTP errors

- A `data-gosx-region` refresh that receives a 4xx or 5xx response now moves
  from `pending` to `error` without replacing its server-rendered or last
  successful fragment. Busy and request markers clear when the request settles,
  and a later successful refresh recovers the region to `ready` normally.
- `gosx:region:error` reports the region element, request URL, and numeric HTTP
  status without exposing the response, response body, headers, or status text.
  Authored-source and generated-minified runtime suites hold the contract.

## v0.53.0 (2026-08-22)

### Added: one structured result can drive redirects and visible action feedback

- `action.Context.RedirectWithMessage` carries the same completion message
  through native POST-redirect-GET and managed-form JSON responses. Apps no
  longer need a separate session flash merely to explain a successful redirect.
- Pages can render a `data-gosx-toast-host` to opt into visible managed-action
  feedback. Success notices dismiss automatically after six seconds, errors
  remain until dismissed, both use accessible status semantics, and stable
  `gosx-toast*` classes let the application own presentation.
- Redirect-backed managed actions project their toast only after soft
  navigation settles, so feedback lands in the destination page instead of an
  outgoing DOM tree that is about to be replaced.

- `action.WantsJSON` is now the public authority for managed-action request
  negotiation. Applications that genuinely need to branch can share GoSX's
  `Accept`, `Content-Type`, and `X-Requested-With` interpretation instead of
  reimplementing it.

### Fixed: structured action failures stay failures across HTTP redirects

- Managed navigation now treats a structured result's `ok` field as
  authoritative even when the fetch followed an HTTP redirect to a successful
  page response. Validation and action failures therefore cannot be silently
  promoted to success by transport status.

## v0.52.1 (2026-08-22)

### Added: a screen-space pixel floor for compute particles and named materials

Attenuation scales a point sprite by distance, so any moving system sweeps
each sprite's projected size every frame. A sprite that dips below one pixel
stops covering a pixel and winks on and off against the pixel grid. That
scintillation reads as flicker, and viewers describe it as a render error
rather than as motion.

Point layers have always had `Points.MinPixelSize` for this. Two paths had
no equivalent:

- **Compute particles.** `scene.ParticleMaterial` carried no floor, so the
  only way to steady a scintillating particle system was to switch
  `Attenuation` off and lose the depth cue with it. It now carries
  `MinPixelSize` and `MaxPixelSize`, lowered through the IR to the runtime.
  The WebGPU backend already read `material.minPixelSize`; it was waiting on
  a field the Go API never exposed, so that path needed no change.
- **Named materials.** A GLB-derived point layer has no `Points` struct of
  its own — its render properties come from the `<Material>` it binds to —
  and neither the material normalizer nor named-material application carried
  `minPixelSize`. Such a layer therefore could not be floored at all. Both
  now carry it.

Neither field changes existing scenes: zero means unfloored, the previous
behaviour.

## v0.52.0 (2026-08-22)

### Added: accessible disclosure is framework substrate

- Disclosure and modal behavior now ships in both the lean
  `App.EnableNavigation()` payload and fetched bootstrap bundles, guarded by
  one idempotent `window.__gosx.disclosure` authority. Loading both paths does
  not install duplicate document listeners.
- `data-gosx-disclosure-*` owns topmost Escape handling independent of current
  focus, initial/first/panel focus fallback, a wrapping Tab trap, connected
  focus return, and exact restoration of background `inert` state for modal
  panels. Soft navigation closes and cleans active disclosures without
  returning focus into disconnected markup.
- Core attribute constants and IR typo recognition cover the disclosure,
  target, close, backdrop, initial-focus, and modal contracts.

### Fixed: route links remain current while the query changes

- A queryless managed link now marks its same-path route current even when the
  current URL has a query string. An explicitly authored query remains exact,
  while ancestor and root behavior is unchanged. Client refreshes and
  server-rendered file routes use the same rule.

## v0.51.1 (2026-08-21)

### Fixed: a version-pinned golden broke every release

The dashboard strict-props conversion test normalized the footer's live
clock to TIME but pinned the framework version the same footer stamps, so
the golden stopped matching the moment the version was bumped and the
v0.51.0 release failed its own test-unit gate. The version is incidental
to what that golden proves — that the conversion renders identical BYTES —
so it is now normalized to VERSION exactly like the clock. Releases no
longer require hand-editing a golden.

Carries the same client fixes as v0.51.0, whose release never published.

## v0.51.0 (2026-08-21)

### Fixed: four client fixes were lost when main was squashed

main was reset to a single orphan commit on 2026-08-18, detaching 1744
commits of history and every release tag. v0.50.x was then built on that
snapshot, which predates four client fixes, so releases regressed. This
release reattaches the history — every tag from v0.45.2 through v0.50.1 is
reachable from main again — and restores the two fixes the snapshot never
carried.

- **An inline authored material on a points layer never reached the GPU.**
  Points normalization rebuilt each layer from a whitelist that carried only
  a named `material` string, while the mesh, instanced-mesh and model
  normalizers carried the authored shader through. A layer authoring its
  shader inline arrived stripped, and both backends silently drew it with the
  builtin points program. Nothing failed loudly: the shader was never handed
  to the GPU to fail, and the render loop still ran because the animation gate
  reads the raw props scene. Measured on the affected page: 531 draw calls,
  zero authored shader uploads, zero `time` uniform uploads.
- **Soft navigation re-executed runtime chunks over a config change.**
  Managed head scripts were matched by full `outerHTML`, so the same module
  carrying different per-route configuration looked like a different script
  and was re-fetched and re-executed. Managed scripts now match on module URL,
  and the retained node receives the incoming route's configuration, which the
  scene runtime reads lazily off the live tag.
- **Hubs stayed dead after a back-forward-cache restore.** Only the socket's
  close event scheduled a reconnect, and a frozen page is not guaranteed to
  deliver it. `pageshow` now revalidates from the socket's actual state.

### Known: the bootstrap TypeScript migration is unfinished

31 of the 70 `bootstrap-src` sources are still `.js`. They are all
deliberately unbalanced prefix/suffix fragments that are concatenated into a
chunk, so no TypeScript parser can read them standalone; the 39 already
migrated were exactly the balanced ones. Finishing the migration requires
moving the bundler's transpile boundary from per-source to per-chunk, which
changes source-map generation, and is tracked separately.

## v0.50.1 (2026-08-22)

### Added: static CSRF coverage for mutating file actions

- **Check 1a — a mutating file-action form must carry a CSRF control
  (error).** The same check now recognizes a static POST, PUT, PATCH, or
  DELETE `<form action={actionPath("name")}>` and requires a descendant
  form control named `csrf_token` when the complete tree is statically
  visible. Plain elements and fragments may sit between the form and the
  control. Component calls, expression holes, spreads, raw HTML, and dynamic
  control names produce a warning instead of an error because they may render
  the token at runtime.
  GET forms and native/external actions remain outside this file-action
  contract. The diagnostic mirrors `session.Manager.Protect`'s form-field
  fallback so a deployed action cannot silently fail solely because its
  page omitted the token.
- Authentication and forms documentation plus the docs templates now explain
  the session.Manager.Protect pairing and the csrf_token control contract.

### Fixed: duplicate form attributes follow browser behavior

- Strict form-action analysis now uses the first direct action and method
  attributes, so later duplicates cannot hide a mutating file action or change
  a native/GET classification.
- Regression coverage now exercises duplicate attributes and every unsafe
  method.

## v0.50.0 (2026-08-21)

### Added: static bearer token middleware

- `auth.RequireBearerToken` protects internal and service-to-service handlers
  with one configured RFC 6750 bearer token. It requires exactly one
  `Authorization` header, parses the token68 credential, and compares its
  SHA-256 digest in constant time.
- `auth.BearerOptions` controls the escaped `WWW-Authenticate` realm and can
  hide an unconfigured optional route as a 404. Empty configuration never
  authenticates, and rejected credentials are never logged or echoed.

### Changed: document composition has one explicit renderer

- `server.HTMLDocument` now accepts a `*server.DocumentContext`, which is the
  single document-shell entry point for titles, language, head content, body
  content, body attributes, status, request metadata, and CSP nonce threading.
- Titles are escaped as text, language values are trimmed and escaped, body
  attributes compose with GoSX's framework attributes, and the framework owns
  exactly one responsive viewport meta tag.
- `HTMLDocument` treats its input context as immutable and retains a
  request-prepared head. Direct contexts receive one framework-owned document
  contract on a private copy, so custom renderers can delegate to
  `HTMLDocument` without duplicating the contract or rewriting arbitrary
  `RawHTML`.
- The pre-v1 clean break removes the overloaded
  `HTMLDocumentWithLanguage`, `HTMLDocumentWithNonce`, and
  `HTMLDocumentWithBodyAttrs` helpers. Existing layouts should populate a
  `server.DocumentContext` and call `server.HTMLDocument`.
- `PageState.SetLanguage` / `Language` make the document locale explicit, and
  `route.RouteContext.Document(defaultTitle, body)` is the native route seam
  that composes the full request-scoped context without dropping route or
  runtime state. Generated scaffolds opt into English explicitly.

### Breaking — removed navigation and managed-script loading helpers

- **`server.NavigationScript` and `server.NavigationScriptWithNonce` are
  removed.** Call `app.EnableNavigation` instead. It owns navigation-runtime
  injection and threads the request's CSP (Content Security Policy) nonce for
  you, so you no longer add the navigation script by hand.
- **`ManagedScriptOptions.Load` is removed**, together with the fetch/eval
  loading mode it selected. A managed script now always loads through a real
  DOM `<script>` element, with an explicit type, cross-origin policy, and
  referrer policy.
- Compose the document shell through
  `server.HTMLDocument(*server.DocumentContext)` (see "Changed: document
  composition has one explicit renderer" above). It threads the CSP nonce
  through navigation, inline helpers, and managed scripts, and strips nonces
  from shared-cacheable responses.

### Added: a shared component call executes end to end for a strict caller

- **A strict caller's shared component call now renders.** WP4 (v0.49.0)
  proved the Go projection type-checks a call through a relative import
  (`import ui "./ui"`; `<ui.TeamMark Tone={props.Tone}/>`), but `ir.Lower`
  still refused the call outright for a strict caller, and the file
  renderer had no way to execute one even where it compiled. Both gaps are
  closed. `TeamMark`, the app that motivated this work, no longer needs a
  separate, already-drifted copy in every page directory that renders it.
- **`ir.Lower` accepts the call by SHAPE alone**, never by field: a dotted
  tag whose alias names a relative (`./` or `../`) import in the file's own
  `Program.Imports` is admitted, and only its spread-versus-named-attribute
  shape is checked (`ir.SplitMemberTag`, `ir.IsSharedImportPath`). Lower
  performs no file I/O — the LSP runs it on every keystroke with no
  debounce — so it cannot and does not check whether the target directory
  declares a matching component; that proof belongs to `gosx check`.
- **`gosx check` (strictcheck) resolves a shared import through the real Go
  compiler.** It loads the target directory (`transpile.LoadPackageDir`),
  builds its component map (`transpile.CollectSharedComponents`), and adds
  the target's own projected Go to `goCheck`'s overlay at a virtual path
  inside the target's real directory, so `go list` resolves its true Go
  import path and the caller's rewritten import statement resolves against
  real declarations. A shared import that resolves outside the project's
  `app/` directory is rejected with a diagnostic naming the import and both
  directories: `gosx build` stages only `app/`, `content/`, and `public/`
  into the deployment bundle, so a shared component elsewhere would
  type-check locally and then not ship.
- **The file renderer loads and executes the target component.**
  `route.fileProgramRenderer.writeSharedComponent` resolves the target
  directory relative to the rendering `.gsx` file's own directory
  (`fileRenderOptions.SourceDir`, threaded from the file router's existing
  path), compiles every `.gsx` file there through the same stat-keyed cache
  a page renders through, and renders the resolved component on a second
  renderer bound to its own `ir.Program` — `writeLocalComponentWithChildren`
  requires this, because a node ID means nothing outside the `Nodes` slice
  that owns it. Following PR #246's contract, children render on the
  PARENT renderer (which owns the call node) before the finished node
  crosses to the child renderer. A shared call carrying children into a
  component that does not place `{children}` fails closed with the same
  message a same-file call gives, rather than silently dropping the
  content — `ir.Lower` cannot prove this for a shared call (no I/O), and
  the Go compiler cannot catch it either (every strict component projects
  a variadic `children` parameter that accepts any number of arguments), so
  this is the one point that ever proves it.
- **`transpile.TranspilePackageWithSharedImports`** and
  **`transpile.LoadPackageDir`** are new exported entry points; every
  existing exported function keeps its old signature and behavior
  unchanged with a nil or absent shared-imports argument.
- Known, accepted limitation: an editor's live diagnostics can lag `gosx
  check` for a field typo at a shared call site, because resolving the
  target directory on every keystroke (the LSP's synchronous, no-debounce
  loop) is worse than a brief lag. `gosx check` and the build gate remain
  authoritative.

### Changed: examples/gosx-docs's StatCard, CapabilityTag, and Tooltip move to `.gsx`

- **`StatCard` and `CapabilityTag` are now shared `.gsx` components** in
  `examples/gosx-docs/app/ui/`, reached the same way `<ui.TeamMark/>` is:
  an ordinary relative import. `StatCard`'s 7 existing call sites moved
  from `{StatCard(value, label)}` to `<ui.StatCard Value={value}
  Label={label}/>`; `CapabilityTag` had no call sites to move.
- **`Tooltip` also moved**, and keeps no Go-callable form: its trigger
  content only has a channel through `{children}`, which binds at a
  nested call site inside another component's body, never at a Go-side
  render entry.
- **`CodeBlock` stays hand-built in Go.** Its job is embedding
  already-rendered, syntax-highlighted HTML as raw markup, and a strict
  component has no channel for that: a typed props field may only be a
  scalar or a same-file struct, never a `gosx.Node`, and `{children}` binds
  only at a nested call site, never at a Go-side render entry
  (`route.ProgramRenderEnv` carries no `Children` field). `CodeBlock`'s 103
  call sites all render it as an entry, so neither channel is open to it.
  `examples/gosx-docs/app/components.go`'s own raw (`gosx.El`-family)
  element-building call count drops from 13 to 7 as a result: 6 eliminated
  (`StatCard` 3, `CapabilityTag` 1, `Tooltip` 2), `CodeBlock`'s 7 remain.
### Added: a strict file-routed Page/not-found/error entry can declare typed root props

- **`component Page(props: PageProps)` now renders its file module's own
  `Load` return value as typed, proven props** (gosx#248). Before this
  change, a strict render entry that declared props always failed to
  render: the file renderer had no root props binding. A zero-props strict
  entry could compile, but could not read its own loader's data either —
  `data`, `request`, and `params` stay legacy-only reflective bindings, so a
  strict page had no supported way to use `Load`'s result at all.
- `renderFilePage` (`route/filesystem.go`) now passes `ctx.Data` — set from
  this page's own `Load` hook before it renders — as `EntryProps` to
  `renderFileNode`. A legacy (non-strict) entry never reads `EntryProps`, so
  this changes nothing for it: it stays byte-identical.
- The typed value is proved through `strictSpreadProps`, the exact boundary
  a nested `<Component {...props}/>` call already runs on every render: the
  reflect kind must be exactly `Struct`, and every rendered field is
  re-checked against its declared leaf type.
- A `Load` hook that returns `map[string]any` — every existing app's
  shape — now fails closed with a message naming the component, its
  declared props type, and what to return instead of a map. It never
  silently coerces the map into a struct. A `Load` hook that returns the
  wrong struct type, or one missing a rendered field, also fails closed,
  and the message names the file and the component, not just the mismatch.
- `strictcheck.CheckFile`'s blanket refusal of a props-bearing strict
  render entry is narrowed to what the render path actually cannot bind: a
  `layout.gsx` entry. No code path calls a layout's own module's `Load`
  hook, so a layout's `EntryProps` is always `nil`; a Page, index,
  not-found, or error entry can bind them and now passes this check.
- `examples/dashboard/app/page.gsx`'s root page converts to
  `component Page(props: PageProps)`, reading its existing `Load` hook's
  data through typed props instead of the `data` binding. Its rendered
  output is byte-identical to the pre-conversion legacy page (see
  `TestDashboardRootPageStrictPropsMatchLegacyBytes`).
### Fixed: a strict body calling a typed legacy component failed `gosx check`

- **The strict projection now carries a typed legacy component as a signature
  with a stub body** (gosx#240). That change made the composition legal at
  lower time and correct at render time, but the projection retained only
  strict declarations, so the projected Go named a function it did not carry
  and the Go compiler reported `undefined: <Name>` against the author's own
  component. Two seams accepted the composition and the third refused it.
- **The body stays a stub on purpose.** `emitStrictSourceFile` omits legacy
  bodies because they name `data`, `request`, and application helpers that
  ordinary Go cannot resolve, and the legacy runtime interprets them later.
  Only the caller's reference must resolve during the package type check, and
  a signature carries that. Emitting the real body would reintroduce the
  unresolvable identifiers the projection exists to avoid.
- **An untyped legacy component stays omitted.** A strict body cannot call one
  at all, so no projected reference to it can exist. That call still fails at
  lower time with the diagnostic that names the remedy, never with a bare
  undefined-symbol error from the Go compiler.
### Added: `gosx check` warns on an untyped legacy component

- **`gosx check` now warns on a `func Name(props any) Node` declaration.**
  This is step one of retiring legacy component syntax. GoSX has three
  component shapes today: strict, typed legacy, and untyped legacy. The
  plan collapses them to one. The warning names the component and states
  that this form is deprecated and removed before v1.0. It also names the
  strict replacement: `component Name(props: NameProps)`, with the struct
  declared in the same file.
- The warning does not fail the check. Every existing untyped legacy
  component keeps compiling, checking, and rendering exactly as before.
  `gosx check` still exits 0 on a file that declares one.
- `ir.Diagnostic` gains a `Severity` field (`SeverityError`, the zero
  value, or `SeverityWarning`). The new `ir.ValidateWarnings` function
  returns advisory findings that never block `gosx.Compile` or `gosx
  check`, unlike `ir.Validate`'s diagnostics. The Language Server Protocol
  (LSP) server maps `SeverityWarning` onto the LSP `Warning` severity, so
  an editor renders it as a warning, not an error.
- A zero-props legacy function (`func Page() Node`, with no props
  parameter at all) does not warn. It is the dominant page and layout
  entry shape today, with about 72 declarations in this repository alone.
  Most of them read route-loader data or route parameters, which a
  zero-props strict component cannot reach yet. Warning on it now would
  bury the untyped legacy signal this change targets.
- `README.md` and the `examples/gosx-docs` docs site now teach the strict
  `component Name(props: Type)` form as the one way to declare a
  component. The legacy Go-function form appears only in a clearly marked
  deprecation note with conversion guidance. It also appears in the pages
  that document islands and engines, which still require it.

### Added: whole-application static correctness checks, before build and in the editor (gosx#249)

- **A new warning severity channel.** `ir.Diagnostic` carries a `Severity`
  field (`SeverityError`, the zero value, or `SeverityWarning`).
  `ir.ValidateWarnings` is a sibling of `ir.Validate`: it runs the same
  no-I/O pass over one `*ir.Program`, but returns only warnings. Nothing in
  the fatal compile path (`gosx.Compile`) calls it. `strictcheck.Options`
  gains a `Warnings *[]ir.Diagnostic` field; a whole-project check appends
  its warning-severity findings there instead of failing the build.
  `cmd/gosx check` and the build gate (`gosx build`) both print collected
  warnings to stderr and still exit 0. `lsp` maps a warning to LSP
  `SeverityWarning` (2) and reports it beside every error.
- **Check 1 — a form action must resolve to a registered action (error).**
  `strictcheck.validateFormActionContract` (`strictcheck/formaction.go`)
  reads a static `action`/`formaction` attribute holding
  `actionPath("name")` and confirms `"name"` is a key in the page's
  `route.FileActions`, read from a composite literal in a `*.server.go`
  file. An unresolved name is a guaranteed 404: `route.RouteContext.
  ActionPath` builds the URL with no such lookup. This is the
  `examples/dashboard` defect from the framework owner's premise: a form
  posting to an action nothing ever registered.
- **Check 2 — a required control must stay reachable (warning, heuristic).**
  `strictcheck.validateRequiredReachabilityContract`
  (`strictcheck/requiredreach.go`) cross-references a `required` control's
  class and id against every `*.css` file under the project's `public/`
  directory for a rule this scan recognizes as hiding it (`display: none`,
  `visibility: hidden`, `opacity: 0`, or the `position: absolute` plus
  zero/1px clip-box "visually-hidden" idiom). A browser refuses to submit a
  form holding a required control it cannot focus — silently, with no
  request and no console error. Every message states plainly that the
  match ignores the cascade, specificity, and ancestor combinators, and
  says so is a heuristic to verify by hand.
- **Check 3 — every routable page must be mounted (warning).** `strict
  check.validateRouteMountContract` (`strictcheck/routemount.go`) resolves
  every `router.AddDir` call in the project (the `runtime.Caller(0)` +
  `filepath.Dir`/`filepath.Join` idiom, and `server.ResolveAppRoot`) to an
  absolute directory, asks `route.ScanDir` — the framework's own
  file-route discovery — what each one actually mounts, and flags a
  `page.gsx`/`index.gsx` outside every mounted tree. If any `AddDir` call's
  target cannot be resolved with confidence, the whole run stays silent
  rather than risk a false positive: an unresolvable call could mount
  anywhere.
- **Check 4 — a template's `data.X` read must resolve to a loader key
  (warning, heuristic).** `strictcheck.validateDataLoaderKeysContract`
  (`strictcheck/dataloader.go`) reads a page's `Load` hook (also matched
  across a `route.FileModuleFor(source, opts)` registration one directory
  up, for a shared parent server file registering a dynamic child route),
  and — only when every return path is a fully literal
  `map[string]any{...}` — flags a `data.X` read whose `X` never appears.
  A page with no `Load` hook at all resolves to a confidently empty key
  set: `data` is never assigned, so every read is certain, always nil. A
  `Load` built through a helper call, a merge, or a `Bindings` hook that
  might overwrite `data` abstains instead of guessing.
- **Check 5 — a `data-gosx-*` attribute must name a real primitive with a
  well-formed value.** `ir.ValidateWarnings` flags a name within edit
  distance 1 of a known declarative navigation primitive (`data-gosx-
  reorder`, `-heartbeat`, `-filter`, `-link`, and the rest of the
  `server/navigation_contract.go` and `runtime_contract.go` family) as a
  likely typo (warning) — scoped to that one closed family, not every
  `data-gosx-*` name in the framework, so an unrelated attribute (`data-
  gosx-motion`, `-scene3d-*`) stays out of scope. `ir.Validate` gains
  error-severity value-shape checks for `data-gosx-heartbeat-interval` and
  `-revalidate-interval` (the shared whole-seconds/whole-minutes grammar),
  `data-gosx-link-current-policy`, and `data-gosx-prefetch` (each a fixed
  enum two existing normalizer functions already silently coerce an
  unrecognized value into).
- **Every check accumulates I/O-heavy work in `strictcheck`
  (`gosx check`, the build gate), never in `ir.Lower`'s per-keystroke
  path.** The LSP runs `ir.Validate`/`ir.ValidateWarnings` — no file I/O —
  on every keystroke, unchanged: this covers check 5 in full. `lsp` gains
  a second cadence for the checks that do need file I/O: `textDocument/
  didSave` now runs `lsp.AnalyzeProject` (checks 1, 2, and 4 — the ones
  scoped to one package directory) and republishes the combined
  diagnostic set; the server's `initialize` response now advertises save
  support (`textDocumentSync.save`) so a real client actually sends the
  notification. Check 3 (route mount) still needs every `.gsx` file and
  every `router.AddDir` call in the whole project tree, a cost this
  package does not ask an editor to pay on every save, so it remains
  `gosx check`/build-gate only.
- **A `*.gotmpl` sibling abstains a check the same way an unresolvable
  registration call does.** `cmd/gosx/templates/docs/` — the scaffold
  `gosx init` copies into a new project — ships `page.server.gotmpl`
  beside every `page.gsx` that needs one, `main.gotmpl` at its root, and
  no live `*.server.go` or `main.go` at all: `gosx init` renders each
  template into a real file only when scaffolding a new project, never
  before. Checks 1 and 4 (`strictcheck.hasUnrenderedServerGoTemplate`,
  `strictcheck/servergo.go`) abstain when a `*.server.gotmpl` sits where
  the expected `*.server.go` would; check 3
  (`strictcheck.hasUnrenderedMainTemplate`, `strictcheck/routemount.go`)
  abstains for a page below a directory holding an unrendered
  `main.gotmpl`. Before this existed, the first `gosx check` run across
  this repository reported 3 errors and 11 warnings, every one inside
  that same scaffold, all false — the framework's own tooling reporting
  its own scaffold as broken, which is exactly the "first impression is
  noise" outcome a check that stays trustworthy must avoid. Run again
  after fixing it, all five checks produce zero findings across this
  entire repository; the checks landing beside this one (`ir.
  ValidateWarnings`' own untyped-legacy-component check) are unaffected
  and continue reporting normally.

### Added: a Go caller can place a Go-computed node in a .gsx render entry's children slot

- **`RenderProgramComponent` takes a new `children ...gosx.Node` parameter**
  (gosx#226, gosx#246). A Go handler that renders a `.gsx`-authored component
  through `RenderProgramComponent` can now pass one or more Go-computed
  nodes — an island's rendered HTML, most often — for the component to place
  wherever its body writes `{children}`. Before this, only a nested
  `<Component>...</Component>` call inside another component's body could
  reach that hole; a Go caller rendering the entry component itself had no
  way in, and built the surrounding markup by hand with `gosx.El` instead.
- **The added parameter is variadic, so no existing call changes.** A call
  that passes no children reproduces the exact prior behavior: an
  unresolved `children` identifier still fails soft to empty. Passing
  children against a legacy (non-strict) component fails closed with an
  error, since a legacy render entry has no `{children}` hole to bind them
  to.
- **Children stay unproven by design, exactly as gosx#246 defined them at a
  nested call site.** They never enter `PropsFields`, `PropsPaths`, or
  `PropsSlices`, and `setStrictComponentChildren`'s refusal to overwrite a
  proved props field still holds — the render entry proves `Props` through
  `strictSpreadProps` directly against the caller's struct, never through a
  map `EntryChildren` could write into, so a declared `Children` props
  field and Go-supplied entry children coexist without conflict.
- **`RenderProgramComponentNode` returns a `gosx.Node` instead of a
  string**, so the result composes directly into a `gosx.El(...)` tree
  instead of forcing a caller to wrap the rendered string in `gosx.RawHTML`
  by hand. It wraps the render with `gosx.RawHTML` exactly once; nothing
  re-renders or re-escapes the result.
- **`examples/dashboard`'s chrome.gsx gains a `Card` component**, and
  `main.go`'s `chromeCard` helper calls `RenderProgramComponentNode` to
  splice a chrome header, an island node, and (for the counter page) a
  no-JS fallback into it. This converts the 9 `gosx.El("div", class="card",
  ...)` call sites the framework's own examples audit attributed to this
  gap, dropping `examples/dashboard`'s raw element-building call count from
  58 to 49.
- **This does not close the remaining 7 call sites the same audit
  attributed to "layout chrome needing head and body injection hooks."**
  `Layout` in `examples/dashboard/main.go` needs three separate injection
  points — a per-route title and a per-request preload-hints node inside
  `<head>`, the page content inside `<body>`, and an island manifest script
  at the end of `<body>`, after content the file renderer has not finished
  writing when `<head>` closes. `RenderProgramComponent` and
  `RenderProgramComponentNode` bind one `children` slot, repeatable but
  always the same content on each repeat (gosx#246's own two-holes test
  pins this). One slot cannot address three distinct injection points.
  Named, multiple slots are a separate, unimplemented capability; `Layout`,
  `Sidebar`, and `Footer` still build their markup with `gosx.El`.

### Added: named slots close the gap one `{children}` hole left (gosx#249)

- **A strict component may now declare any number of named slots**, each a
  bare reserved identifier `slot<Name>` (`{slotTitle}`, `{slotPageHead}`),
  parallel to `children` but distinct from it and from every other named
  slot. `internal/strictcomponent.IsSlotBindingName` names the one shape
  every seam recognizes: `slot` followed by an upper-case-initial name. A
  layout-shaped component can now express the three-plus injection points
  one `{children}` hole could not — a per-route title, an island
  preload-hints node, the page body, and an end-of-body hydration
  manifest — each with its own name, none of them the same content
  repeated (see `TestMultipleNamedSlotsAddressDistinctInjectionPoints`).
- **A Go caller supplies a named slot through `ProgramRenderEnv.Slots
  map[string]gosx.Node`**, keyed by slot name (`"Title"`, not
  `"slotTitle"`), threaded to `fileRenderOptions.EntrySlots` the same way
  `Children` reaches `EntryChildren`. A key naming a slot the render
  entry's body never declares fails closed with a descriptive error,
  following `validateStrictCalleeChildren`'s arity-rule precedent
  (ir/lower.go) — supplying content a callee cannot place is a caller
  error, not a silent no-op. A slot the body declares but `Slots` does not
  supply stays an unresolved scope identifier and renders empty, exactly
  the way an unsupplied `{children}` already does.
- **Slots stay unproven, exactly as `{children}` already is.** A slot
  value never enters `PropsFields`, `PropsPaths`, or `PropsSlices`; the
  render entry proves `Props` directly against the caller's struct,
  independent of any slot supplied beside it. A slot value is also
  restricted to child-expression position, the same restriction
  `{children}` already has (`class={slotFoo}` fails to check, for the same
  reason `class={children}` does): a slot carries one opaque `gosx.Node`
  the caller already rendered, not scalar data a caller could read a field
  of.
- **The end-of-body ordering case is closed for a pure `.gsx`-to-`.gsx`
  nested call, with no Go glue and no relaxation of the no-function-calls
  rule in strict expressions.** Two slot names, `PreloadHints` and
  `PageHead`, are framework-filled: no caller writes a `.gsx` expression
  or a `Slots` entry for them anywhere. `writeLocalComponentWithChildren`
  (route/fileprogram.go) computes and binds them itself, immediately after
  the call site's own children have fully rendered (any island those
  children registered is already reflected) and before the callee's own
  body walks — the identical two-step order `writeLocalComponent` already
  used for `children` (render children first, walk the callee body
  second), just with two more values computed in that same window. The
  renderer fills a reserved hole; the `.gsx` author only writes a
  placement, never a computation. `TestFrameworkFilledSlotReflectsIslandsRegisteredByChildren`
  (route/named_slots_test.go) proves it end to end: the manifest script
  placed at the very end of the body names the island the children
  registered, and a snapshot taken before those children render proves the
  two values genuinely differ — the ordering guarantee is load-bearing,
  not incidental.
- **`emitStrictComponent`'s Go projection places each slot parameter
  before the variadic `children ...gosx.Node`** (transpile/transpile.go)
  — Go forbids any parameter after `...T`, so a slot parameter can never
  follow it. `strictcheck.CheckFile` transpiles through this path, so
  `gosx check` depends on the ordering. `emitComponentCall`'s nested-call
  projection supplies a zero `gosx.Node{}` for each declared slot a call
  site does not otherwise resolve — this projection has no `slot="Name"`
  call-site syntax yet, so every nested call takes the "declared but not
  supplied" branch (see the next point). Fixing this exposed a latent
  instance of a pre-existing, unrelated bug (confirmed present on `main`
  before this change): a propless strict component's nested call site
  wrongly received a `gosx.Props()` `AttrList` argument whenever the call
  passed slots or children. This change closes the slots-only instance of
  that bug; the pre-existing children-only instance is closed separately,
  below ("Fixed: a propless strict component's nested call site rejected
  children and slots").
- **A caller-side `slot="Name"` attribute for a `.gsx`-to-`.gsx` nested
  call is implemented separately, below** ("Added: a `.gsx` page can fill
  a named slot on a `.gsx`-to-`.gsx` nested call, with no Go glue").
- **`examples/dashboard`'s `Layout`, `Sidebar`, and `Footer` convert to a
  new `layout.gsx`**, dropping the raw `gosx.El` call count from 49 to 42
  (all 7 of the layout-chrome sites the prior entry named). `Sidebar` and
  `Footer` are now plain strict components — `Footer` takes a `Message`
  prop rather than a slot, since its per-request value (built with
  `time.Now()`, which a strict expression cannot call) is scalar data, not
  markup a slot's element-content-only contract could carry. `Layout`
  declares `{slotTitle}`, `{slotPreloadHints}`, `{children}`, and
  `{slotPageHead}`; `main.go`'s `chromeLayout` supplies all four in one
  `RenderProgramComponent` call, since `/counter` and `/kitchen-sink`'s
  own page content is deliberately hand-written Go (it needs real
  signals, handlers, and island VM opcodes a strict `.gsx` body cannot
  express) — the same "content built first, then the layout wraps it"
  order every `route.LayoutFunc` already guarantees, not a new ordering
  arrangement this conversion had to invent.
- **The converted layout's rendered `/counter` and `/kitchen-sink`
  responses were diffed against the pre-conversion output.** After
  masking the wall-clock timestamp and normalizing insignificant
  inter-tag whitespace and void-element self-closing (`<meta ... />` vs
  `<meta ...>` — HTML5 parses both identically), the two are
  byte-identical: same doctype, same tags, same attributes, same nesting,
  same text, same island manifest content, in the same order. The
  unnormalized diff is whitespace-only, a side effect of `gosx fmt`'s
  canonical multi-line formatting (each `.gsx` grammar collapses a
  whitespace-only text node between tags to one space — ir/lower.go's
  `lowerText`) against a pre-conversion hand-written compact HTML string;
  no document structure changed.

### Fixed: a propless strict component's nested call site rejected children and slots

- **`emitComponentCall`'s Go projection (transpile/transpile.go) no longer
  passes a stray `gosx.Props()` argument to a propless strict callee.**
  `emitStrictComponent` emits no leading props parameter for a strict
  component that declares none, but `emitComponentCall` unconditionally
  supplied a `gosx.Props()` `AttrList` value as the first argument at any
  nested call site whose children (or, after the named-slots change
  above, named slots) were non-empty — a type error `gosx check` reported
  as `cannot use gosx.Props() ... as gosx.Node value`. This predates named
  slots and is independent of them:
  `TestCheckFileAllowsProplessStrictCalleeWithChildren`
  (strictcheck/check_test.go) reproduces it with no slots at all, fails on
  unmodified `origin/main`, and passes with this fix.
- **The fix distinguishes a propless strict callee from an untyped legacy
  one** (`isProplessStrictComponent`): only the latter's declared
  parameter (`props any` or `props gosx.AttrList`) can receive a
  `gosx.Props()` value, so only it still receives one. A strict callee
  with a declared props type never reaches this code path at all
  (`emitGSXElement` routes it through `emitTypedComponentCall`), so this
  narrows an existing rule rather than adding a new one.

### Added: a `.gsx` page can fill a named slot on a `.gsx`-to-`.gsx` nested call, with no Go glue

- **A static `slot="Name"` attribute on a direct child of a nested
  component call fills that named slot** — `<Layout><div
  slot="Title">Standings</div><p>page content</p></Layout>` places
  `<div>Standings</div>` (the whole tagged element, not just its inner
  text — the same "one opaque `gosx.Node`" contract every other slot
  supply already keeps) in Layout's `{slotTitle}` hole, and folds `<p>page
  content</p>` into the ordinary `{children}` group. This is the `.gsx`
  page composing a `.gsx` layout the owner named when this task was
  redirected: before this change, a named slot was reachable only from a
  Go caller through `ProgramRenderEnv.Slots`, so a pure `.gsx`-to-`.gsx`
  composition could hand a layout its default children and nothing more.
- **The child's own `slot` attribute is stripped before it renders** —
  `ir/lower.go`'s `partitionCallSlots` removes it from the element's
  `Attrs` whether the slot supply is valid or not, so it never leaks into
  the output as a stray HTML attribute.
- **A slot name must be a static string literal.** `slot={someExpr}` fails
  to compile: "slot must be a static string literal... a computed slot
  name... would have to be evaluated before the callee's children are
  known, which reintroduces the ordering problem named slots close." A
  computed name would need its value at partition time, before the
  callee's children (and therefore its render order) are settled — exactly
  the ordering problem the framework-filled `slotPreloadHints`/
  `slotPageHead` slots (the prior entry) close by keeping that computation
  inside the renderer, never inside a `.gsx` expression. No case surfaced
  during this work where a literal name was insufficient; if one exists,
  it is not in this codebase's own examples or test suite.
- **`slot="Name"` is meaningful only on a DIRECT child of a component
  call.** Two mistakes both fail closed with the same diagnostic instead
  of silently joining the default children group: a slot on a plain HTML
  element's own child (`<div><span slot="Title">x</span></div>`, no
  enclosing component call at all), and a slot buried one level too deep
  — wrapped in a plain HTML element or a Fragment before it ever reaches
  the component call (`<Layout><div><span
  slot="Title">x</span></div></Layout>`). An author who mistypes the
  nesting is told so, at the exact element the mistake is on
  (`partitionCallSlots` reports the child's own span, not the enclosing
  call's).
- **A slot supplied but not declared by the callee fails closed at
  compile time** (`validateStrictCalleeSlots`, ir/lower.go) — the same
  arity precedent `validateStrictCalleeChildren` already sets for
  children, now provable statically here because `ir.Lower` has full
  visibility into both the caller's supply and the callee's declared set
  within one compiled program. A slot the callee declares but the call
  site does not tag stays an unresolved scope identifier and renders
  empty, exactly like an unsupplied `{children}` does today.
- **Order at the call site never matters.** A slot-tagged child binds by
  name, not by position among its siblings —
  `TestCallerSideSlotOrderIndependent` (route/named_slots_test.go) proves
  placing the tagged child first or last produces byte-identical output.
  This matters because the OLD, unpartitioned children projection did not
  have this property (see the next two points): `transpile.go`'s call-site
  emission had to change to make it true.
- **Fixed a second, closely related bug this feature's own implementation
  surfaced: `emitTypedComponentCall`'s Go projection (a strict callee WITH
  a declared props type) appended every child — slot-tagged or not — to
  its call positionally, with no awareness that a slot-tagged child
  belonged in an earlier, named parameter position.** That call still
  compiled whenever the argument count matched (a slot count of N plus the
  true children count still fills N-plus-variadic parameters), so a
  caller's markup ORDER, not its `slot="Name"` tags, silently decided
  which child filled which slot — confirmed with a reproduction where
  swapping two children's order silently swapped which one bound to
  `slotTitle`.
  `TestTranspileTypedComponentCallRoutesSlotByName`
  (transpile/named_slots_test.go) is the regression test.
  `emitComponentCall` (the propless-strict / untyped-legacy call shape)
  had the identical defect; `TestTranspileEmitComponentCallRoutesSlotByName`
  covers it too. Both are fixed together, in `emitChildrenAndSlots`
  (transpile.go): it partitions a statically slot-tagged direct child's
  own projection out of the children list at the CST level, mirroring
  `partitionCallSlots`, and `orderedSlotArgs` places each one in the exact
  parameter position `emitStrictComponent` declared it in — a
  declared-but-unsupplied slot still gets its zero `gosx.Node{}`, in
  position, the same as before this feature added call-site syntax.
  Neither call-site emitter duplicates `ir.Lower`'s validation
  (non-static, non-direct-descendant, undeclared): `strictcheck.CheckFile`
  always lowers before it transpiles (`checkPackage`'s builtin stage
  order), so a program that reaches either emitter has already passed
  those checks.
- **`examples/dashboard/chrome.gsx` converts `CounterHowItWorksCard` to
  this mechanism** — the proof this entry is checked against. It is a
  same-file, same-program nested `<HeaderCard>` call with no
  `RenderProgramComponent` anywhere in that specific path: `HeaderCard` is
  a new component (`<div class="card">{slotHeader}{children}</div>`), left
  separate from the existing `Card` component on purpose — adding a second
  hole to `Card` itself and letting `gosx fmt` reformat its body onto
  separate lines would have put a stray whitespace-only text node around
  every existing `chromeCard` call's content (`ir/lower.go`'s `lowerText`
  collapses one to a space), a real behavior change for markup this
  conversion had no reason to touch. `CounterHowItWorksCard`'s own `<h3>`
  heading moves to `slot="Header"`; its five `<p>` steps stay ordinary
  children. The raw `gosx.El(` count in `examples/dashboard` does not
  move: `chrome.gsx` was already `.gsx`, not `gosx.El`-based, before this
  conversion — it stays at 42 (see the prior entry for the 49-to-42 move).
- **The converted component's rendered output was diffed against the
  pre-conversion output**, both in isolation (`CounterHowItWorksCard`
  rendered alone through `RenderProgramComponent`) and for the full
  `/counter` and `/kitchen-sink` page responses (a second worktree at the
  pre-conversion commit, both dashboard servers run, both pages captured).
  After masking the wall-clock timestamp and normalizing insignificant
  whitespace runs to a single space, both diffs are empty: same tags, same
  attributes, same text, same nesting, same order, everywhere on the page,
  not only around the converted card. The unnormalized diff is two spots
  of extra whitespace (three collapsed spaces where the pre-conversion
  output had one, in two places) — `gosx fmt`'s canonical formatting of
  `HeaderCard`'s new `{slotHeader}{children}` body onto separate lines,
  and of the call site's own slot-tagged child onto its own line, each
  adding one more whitespace-only text node than the pre-conversion
  single-`<div class="card">` version had. No document structure changed.
### Added: a strict island now compiles, checks, renders, and hydrates

- **`component Name(props: NameProps)` now compiles with a `//gosx:island`
  directive.** Lowering no longer rejects it. The v0.39-era refusal was
  stale: the island lowerer, the client virtual machine (VM), and the
  render boundary already supported it.
- Two real gaps blocked it, not the whole pipeline. `ir/lower.go` rejected
  the declaration outright. `route/fileprogram.go` also dispatched every
  strict component through the same-file inline renderer before the island
  branch could ever run.
- Typed props cross the client boundary as plain JSON, the same as a legacy
  island. The server proves field coverage and leaf types through
  `localComponentProps`, the same boundary an ordinary strict component
  uses.
- The client VM needed no change. It already exposes every serialized prop
  key as a flat name and as a field of a reserved `props` object
  (`client/vm/island.go`'s `parseProps`). A strict island's `props.Field`
  reads resolve through that existing binding.
- `gosx check` proves a strict island exactly as it proves a legacy one. It
  runs `ir.LowerIsland` for every island component, regardless of syntax.
- `examples/hotswap/counter.gsx` now uses the strict spelling. It renders
  HTML byte-identical to its legacy-syntax predecessor.
- A new browser test, `e2e/strict_island_prod_e2e_test.go`, builds a strict
  island with `gosx build --prod` and serves the production bundle. It
  drives a real Chrome browser through a click that increments the
  hydrated counter, proving hydration, not just compilation.
- **`//gosx:engine` stays rejected.** The file renderer has no typed
  dispatch for an engine surface's per-frame host calls. A strict engine
  body cannot execute faithfully yet. The refusal message no longer cites
  v0.39. It names the real, current reason.
- Every existing legacy island and engine keeps working unchanged. No
  exported API was removed or altered; this release only adds a new,
  previously-rejected declaration shape.

## v0.49.0 (2026-08-18)

### Fixed: LoadFileProgram's documented fragment pattern broke under a `-trimpath` build

- **`route.LoadFileProgramHere` resolves a page's sibling `.gsx` file without
  depending on `runtime.Caller`'s raw path** (gosx#239). A `-trimpath` build
  replaces that path with the calling module's declared path, which does not
  exist on the machine that runs the binary. `gosx build` passes `-trimpath`
  on every build, so the documented "Rendering a fragment from a Go handler"
  pattern broke in every production build, not only some.
- `RegisterFileModuleHere` carried the same weakness in its `.gsx`/`.html`
  extension guess: it called `os.Stat` on the same unreachable path and
  silently fell back to `.gsx`. A `.gsx` page kept working by coincidence; an
  `.html` page lost its registered `Load`, `Render`, and `Actions` hooks
  under `-trimpath`. Both now resolve through the same trimpath-safe path.
- `LoadFileProgram` is unchanged and still takes an absolute path. Its doc
  comment now states plainly why building that path from `runtime.Caller`
  breaks under `-trimpath`, and points callers to `LoadFileProgramHere`
  instead.
- The fragment-handler docs page and the `examples/dashboard` chrome pattern
  now use `route.LoadFileProgramHere`.

### Added: a typed legacy component is treated as strict instead of flattened

- **`func Name(props T) Node`, where `T` is a struct declared in the same
  `.gsx` file, is now a TYPED legacy component** (gosx#240). It carries the
  same `PropsFields` and `PropsPaths` schema a strict component carries, and
  it takes part in strict spread boundaries in both directions: it may
  forward its whole `props` into a strict callee, and a strict body may call
  it, by one spread or by named attributes. Every one of those compositions
  was a compile error before this release, so the change only widens what
  compiles.
- There are now three component categories, not two. A strict
  `component Name(props: T)`, a typed legacy `func Name(props T) Node`, and
  an UNTYPED legacy component — `props any`, an attribute list, a props type
  declared in another file, a props parameter spelled something other than
  `props`, or no parameter at all. The untyped category keeps every v0.48
  rule, including gosx#229's rejection: there is no declared type to recover,
  so nothing about its props can be proved.
- **A whole-`props` forward is proved at the DECLARATION, not at the call
  site.** The caller's props struct must declare every field the strict
  callee renders, with the same declared type; the diagnostic names the
  field, its type, and the read that needs it. Because the proof does not
  depend on how any caller invokes the component, the same body renders from
  every one of its call sites — a struct spread, a map spread, named
  attributes, or named attributes with one omitted, where the boundary
  supplies the Go zero value generated Go would supply.
- **A typed legacy component keeps the legacy render frame's flattened map
  binding.** Its body observes its props exactly as it did in v0.48:
  `props.Children` still arrives, an attribute the struct does not name
  still arrives, and a caller may still spread a map into it. Writing the
  props type down widens what the component may compose with; it does not
  change what the component sees. Binding the struct instead would have
  broken all three.
- gosx#229's diagnostic now reads `untyped legacy component X cannot spread
  props into strict component Y`, because that is what it now means. Its
  hint names the new remedy first: declare the props parameter with a struct
  type declared in this file. The strict-calls-legacy ban reads `strict
  component cannot call untyped legacy component X` for the same reason.
- One residual gap, and it fails closed with a message that names the field
  and the remedy: a typed legacy frame entered by named attributes cannot
  synthesize a zero value for a forwarded field whose declared type is a
  struct or a slice, only for a builtin scalar.

### Added: a body-attribute surface, so a body-level primitive needs no wrapper div

- **`Context.BodyAttrs` / `PageState.BodyAttrs` set attributes on the
  rendered `<body>` element** (gosx#236). `data-gosx-heartbeat` is
  documented as settable on `<body>` itself, but `HTMLDocument` had no way
  to reach it, so an app wrapped its whole page body in a `gosx.El("div",
  ...)` carrying the attributes, plus a `display:contents` CSS rule to keep
  the div out of layout. `BodyAttrs` accumulates across calls, the same
  rule `AddHead` follows, and escapes values through `gosx.RenderAttrs` —
  the same helper `gosx.El` uses for every other element's attributes.
- **`HTMLDocumentWithBodyAttrs`** is the direct-call sibling for a page that
  builds its document by calling `HTMLDocument` itself (for example a
  `router.SetLayout` callback), rather than through `App.renderPage`'s
  `DocumentContext` pipeline, which picks up `BodyAttrs` automatically.
- **`DocumentBodyAttrs`** — the existing helper for a custom `App.SetDocument`
  function building `<body>` through `gosx.El` — now includes app-supplied
  body attributes alongside the framework's own, so custom document
  functions get the same body attributes the built-in renderer does.
- See `NavigationHeartbeatAttr`'s doc comment (`server/navigation_contract.go`)
  for the wrapper-div-to-`BodyAttrs` migration.

### Added: a strict component accepts children

- **A strict component can now place the markup its caller wrote.** Write
  `{children}` in the body, and pass child content at the call site:

  ```go
  component Panel(props: PanelProps) {
      return <section class={"panel tone-" + props.Tone}>
          <h2 class="panel__title">{props.Title}</h2>
          <div class="panel__body">{children}</div>
      </section>
  }

  component Dashboard(props: DashboardProps) {
      return <Panel Title={props.Heading} Tone={props.Tone}>
          <p>{props.Summary}</p>
      </Panel>
  }
  ```

  All three call shapes accept children: a strict caller's named attributes,
  a strict caller's single spread, and a legacy caller's single spread. This
  is a same-file capability. It needs no import and no shared directory.

- **Children are not a prop, and this is exact.** They never enter
  `PropsFields`, `PropsPaths`, or `PropsSlices`. No boundary proof reads
  them, and the explicit-supply rule does not cover them. The renderer binds
  them beside `props`, never inside it.

- **Children arrive already rendered and already proved.** By the time the
  callee sees them they are one opaque `gosx.Node`. The CALLER rendered
  them, in the caller's scope, so every element and every props read inside
  them already passed the caller's own compile, check, and render proofs.
  Nothing is deferred across the call, because nothing is left to prove.

- **The one operation on children is emission.** A body may write
  `{children}` more than once, and each hole emits the markup again, exactly
  as `gosx.Expr(children)` does in generated Go. Every other use stays
  refused: `{children.Field}`, `{"prefix " + children}`,
  `<If cond={children}>`, `<Each of={children}>`, `<Each as="children">`,
  and `class={children}`. The last one matters most — an attribute value is
  written inside quotes, so rendered markup there would produce broken HTML.
  The attribute position uses a separate validator entry point and reports
  "children renders as element content, not as an attribute value".

- **A callee that renders no children rejects child content**, instead of
  truncating it silently: "strict component Panel renders no children;
  remove the child content or render `{children}` in Panel's body". The
  predicate has one owner, `ir.Component.AcceptsChildren`, computed from the
  body before any call site is checked, so the answer does not depend on
  declaration order.

- **A typed legacy callee answers the same rule**, because a strict body may
  call one (gosx#240). Its body places children through the same
  `{children}` hole, and the file renderer binds the name for every same-file
  callee whatever its category. That hole is separate from the older
  `props.Children` channel a legacy body may also read: the channel carries
  the children whether or not the props struct declares the field, and it is
  unchanged. A legacy caller invoking a legacy callee is unconstrained, as
  before.

### Changed: every strict component projects a variadic children parameter

- **`emitStrictComponent` now emits
  `func Name(props NameProps, children ...gosx.Node) gosx.Node`** for every
  strict component, whether or not its body places children. A variadic
  parameter accepts zero arguments, so every existing call site keeps
  compiling and every existing render is byte-identical. Emitting it
  conditionally would need `transpile` to decide "renders children" for
  itself — it walks the CST with no `ir.Program` in hand — and two
  implementations of one predicate drift. Arity stays a gosx-level rule with
  a single owner and a diagnostic better than Go's "too many arguments".
- A consumer that asserts on the projected signature text must update it.

### Added: a shared component projects across a directory boundary

- **`transpile` resolves a call to a strict component declared in another
  directory**, reached through an ordinary relative import (`./ui` or
  `../ui`). `SharedImport` carries one such import's projection facts: the Go
  import path substituted for the relative source text, and the props shape of
  every strict component the target directory declares.
  `CollectSharedComponents` builds that map from the target's already-loaded
  package files, using the identical extraction a same-file typed call runs,
  so a shared call and a same-file call resolve through one set of rules and
  the two projections cannot drift apart.
- **A shared call is held to the same boundary as a same-file call.** The
  existing strict-spread refusal applies unchanged at a shared call site, and
  attribute names resolve to exported Go fields through the same lower-camel
  aliasing. A legacy component is not a valid shared call target: only a
  strict component carries the schema the boundary proves against.
- This is the projection half. `gosx check` is the intended producer of
  `SharedImport`, and until that lands a strict caller's shared call still
  meets the compiler's existing same-file constraint.

### Changed: the bundled examples author pages in .gsx, not raw element calls

- **`examples/basic` and `examples/dashboard` now build their pages from
  file-routed `.gsx`** rather than composing `gosx.El` trees by hand
  (gosx#238). The examples are where the framework's own habits are read, and
  they had been demonstrating the escape hatch.
- The dashboard example was doing worse than that: it already shipped five
  file-routed `.gsx` pages that `main.go` never mounted, so it hand-built the
  same pages beside them and the `.gsx` versions were unreachable. Wiring the
  router removed 52 element-building call sites outright. Running the
  example's own routes also surfaced a settings form posting to an
  unregistered action, which returned 404, and a create-user form missing its
  field-error and value-preservation bindings. Both are fixed.

## v0.48.0 (2026-08-18)

### Fixed: a strict spread from a non-strict component is rejected at compile time

- **A legacy component that spreads its own `props` into a strict component
  is now a compile error** (gosx#229). The composition can never render: a
  legacy render frame binds `props` to the `map[string]any` the file
  renderer builds from the call site's attributes, and the strict spread
  boundary proves field coverage on struct values only, so every execution
  of that path failed with `render strict component X: spread source has
  type map[string]interface {}`. Full transpile refused the same call
  outright, so no execution path ever accepted it. The rule lives in the IR
  validation pass, so one implementation lights it up in `gosx check`, in
  the build gate, and in the editor through the LSP. The diagnostic names
  the legacy caller, the strict callee, and the spread site, and its hint
  names both remedies.
- The rule is narrow by construction. It fires only on the bare `props`
  identifier of the enclosing legacy component. A struct-typed FIELD of
  those props (`{...props.Away}`) keeps compiling and rendering, because the
  field value survives the shallow flatten with its own type; so does a
  legacy-to-legacy spread, a page entry spreading a loader value, a strict
  caller's named attributes, and a strict caller's own `{...props}` forward.
- One acceptance fixture changed. `strict_each_spread_integration_test.go`
  carried a legacy `StandingRow(props TeamMarkProps)` bare-spreading into a
  strict `TeamMark`, blessed as a supported call shape. That shape compiled
  and checked clean and could never render; the fixture now carries the
  strict spelling and renders it, so the claim is proved rather than
  asserted.

### Changed: a spread proves nested struct fields structurally

- **A nested struct-typed field inside a spread is now proved by the fields
  the callee renders under it, not by the declared type's name**
  (gosx#230). Consumers can rely on this relaxation: a sibling `.go`
  converter may build its own type and spread it into a strict component
  whose `.gsx` file declares a differently named nested struct. Two rules
  used to contradict each other — a nested type had to be declared in the
  `.gsx` file, and had to be identical to the type the `.go` converter
  built — which forced authors to flatten nested models into scalar fields
  purely to avoid the second rule.
- The relaxation applies to a spread only. A named attribute at a strict
  call site keeps the exact-type rule, because transpile emits a composite
  literal whose field type the Go compiler proves; keeping the two in step
  costs nothing there. A legacy caller's spread has no generated-Go twin at
  all, so the renderer boundary is its only authority, and the type name
  proves nothing about the value. Nothing is accepted unproved: every read
  path under the root must still resolve to its exact declared scalar type,
  a map is still rejected, and a root the callee forwards on is re-proved by
  the strict callee that consumes it.

### Added: a positioned diagnostic for a .gsx/.go name collision

- **`gosx check` reports a package-level name that a strict `.gsx` file and
  a sibling `.go` file both declare** (gosx#230), instead of letting the Go
  compiler report `redeclared in this block` against a temporary projection
  file the author never wrote. A strict `component MatchupCard` compiles to
  a package-level `func MatchupCard`, and a `.gsx` `type` declaration
  compiles to itself, so both collide with a same-named `.go` declaration.
  The diagnostic names both declarations with their own source positions.
  It skips a sibling file the build never compiles: a `_test.go` file, a
  file of another package, and a file whose build constraint excludes it.

### Changed: the same-file schema rule says why

- **The two diagnostics that require a strict component's props struct, and
  every struct its body reaches, to be declared in the same `.gsx` file now
  carry the reason** (gosx#230). The `.gsx` file compiles into the sibling
  `.go` file's package, so a same-package type looks like it should be
  reachable. It is not, because the Go compiler is not the only reader: the
  file renderer executes the IR and never compiles Go, so it resolves every
  rendered field from schema data the compiler writes into the IR, and the
  compiler builds that data from the one `.gsx` file it is given. The rule
  itself is unchanged.
### Fixed: data-gosx-action-signal no longer requires a WASM engine

- **`data-gosx-set` and `data-gosx-action-signal` now write a shared signal
  even when the page loads no WASM engine** (gosx#233). `actions.ts`'s
  `setSignal` wrote through `window.__gosx_set_shared_signal` only — the
  setter a WASM engine installs — and did nothing when that hook was
  absent: no error, no warning, and every `window.__gosx_subscribe_shared_signal`
  listener stayed silent. With `data-gosx-live-signal` (gosx#228) and the
  pre-existing `data-gosx-region-signal`, that meant a documented refresh
  trigger could do nothing at all on a page with no engine. `setSignal` now
  falls back to `window.__gosx_notify_shared_signal` — the same JS-only
  writer `client/js/bootstrap-src/00-textlayout.js` already uses for its
  own shared-signal store — whenever the engine hook is absent or reports
  an error. An installed engine still wins and is called exactly once; the
  fallback never runs alongside it, so a subscriber never sees a write
  twice.

### Added: render a page's own component from a Go handler

- **`route.RenderProgramComponent` renders a strict component as the render
  entry, with typed props** (gosx#226). A `component Foo(props: FooProps)`
  declaration compiles to an `ir.Component` the file-program renderer only
  reaches by name inside a compiled `*ir.Program` — not a linkable Go
  symbol — so a hand-written `http.Handler` in the same package as a
  `page.gsx` file had no supported way to render one of that page's own
  components into a fragment. `ProgramRenderEnv.Props` now supplies the
  typed props value; the renderer proves it at the exact boundary a nested
  `<Foo {...props}/>` call already runs on every render (`strictSpreadProps`):
  a `nil` Props value still fails closed with the original "no root props
  binding" error, and a `map[string]any` — however it is shaped — still
  cannot prove field coverage. Rendering a strict component this way
  produces byte-for-byte the same markup a nested call to it produces.
- **`route.LoadFileProgram` loads a `.gsx` file's compiled program through
  the file router's own stat-keyed cache** (gosx#226), the same cache a
  file-routed page or layout renders through. A fragment handler that
  calls it renders through the identical cached program the page itself
  uses — an edit to the `.gsx` file reaches both the same way, with no
  second, independently-stale compile path to drift out of sync.
- This closes the fragment-endpoint gap `data-gosx-region` needs: a
  `data-gosx-region-url` handler can now render the page's own component
  instead of hand-mirroring its markup with the low-level `El`/`Attrs`/
  `Text` API. See the runtime docs' "Rendering a fragment from a Go
  handler" section, beside `data-gosx-region`.

## v0.47.1 (2026-08-18)

### Fixed: the release version constant

- `internal/version.Current` and `Number` were left at `v0.45.2` through the
  v0.46.0 and v0.47.0 releases. Both releases therefore shipped a CLI that
  refused to operate on a project pinned to its own version, and downstream
  projects had to set `GOSX_SKIP_VERSION_CHECK` to build. The constants now
  read `v0.47.1`, and the README advertises the same tag.
- `TestREADMEDeclaresCurrentRelease` pins the README against `Current` and
  fails on any stale release string, so a bump that misses one file can no
  longer pass silently.
## v0.47.1 (2026-08-17)

### Fixed: authored point materials never received the frame clock on WebGL

- **`time` is now a reserved auto-uniform on the WebGL authored-points
  path.** The WGSL packer has always resolved `time` from the per-frame
  clock and ignored the authored value; the WebGL path uploaded
  `entry.customUniforms` verbatim instead — the wire's `time: 0`
  declaration placeholder, on every frame. Every shader-clock effect
  (twinkle, depth wrap, per-star impulses) was frozen on WebGL while the
  identical material animated on WebGPU. The render loop itself ran
  (material-clock), so the scene re-rendered an unchanged frame at full
  frame rate.
- Observed in production as the m31labs.dev content-route starfield
  (ForceWebGL) showing no twinkle and no motion while the homepage
  (WebGPU) animated with the same material constants.

## v0.47.0 (2026-08-18)

### Added: live-bound regions

- **`data-gosx-live-src` and `data-gosx-live-interval` declare a live-bound
  text region** (gosx#217): the runtime polls a same-origin JSON object on
  the given interval and patches the text of every descendant carrying
  `data-gosx-live-bind`, a top-level key or a `.`-separated chain through
  nested objects into that object. Only a string, number, or boolean value
  is bindable; a missing key, a null value, or an object or array value
  leaves the element's current text untouched. `data-gosx-live-flash-class`
  retriggers a CSS animation class whenever a bound element's resolved text
  actually changes. Many independent live regions can exist on one page,
  each on its own timer; each fires an immediate first tick at setup,
  subject to the same hidden-tab, in-flight-navigation, and
  interaction guards periodic revalidation already uses, extended here with
  a region-scoped check: a tick skips, and retries next tick, while the
  region contains the document's focused element or an element under an
  active pointer.
- **`data-gosx-region-interval` adds periodic polling to the existing
  `data-gosx-region` fragment-swap primitive** (gosx#217), composing with
  its signal- and hub-event-driven triggers rather than replacing them. The
  interval trigger alone observes the interaction guard above; a signal or
  hub-event refresh still answers its own discrete, user-caused event
  immediately. Every trigger now sends `If-None-Match` once a response has
  carried an `ETag`, treats a 304 as unchanged, and restores the region
  element's own `scrollTop`/`scrollLeft` across a swap.
- **`gosx check` rejects a static `data-gosx-live-interval` or
  `data-gosx-region-interval` value outside the whole-seconds/whole-minutes
  duration subset, and a static `data-gosx-live-bind` value with an empty
  or whitespace-containing key segment**, before the page ever serves.
### Added: declarative list filter and a visibility-aware heartbeat ping

- **`data-gosx-filter` filters a list from a single input**, with no
  bespoke JavaScript (gosx#215). The value names the list: an element
  `id`, or — when no element has that `id` — a CSS selector. Each row
  carries `data-gosx-filter-text`, the text the runtime searches; it
  never reads a row's own rendered text, so the server can normalize
  case and fold in search terms that never render visibly. Filtering is
  a case-insensitive substring match against the input's trimmed value,
  applied 150ms after the last keystroke; an empty input shows every
  row. A row is never hidden while it holds the focused control or the
  pointer sits over it. `gosx-filter-row--hidden` is the class hook the
  application's own CSS styles; `data-gosx-filter-announce` opts an
  input into an "N of M shown" live-region announcement. A filter is
  rebuilt, and its typed query re-applied, at page boot and after every
  soft navigation or revalidation swap — the same rescan lifecycle
  `data-gosx-watch` follows.
- **`data-gosx-heartbeat` sends a periodic, visibility-aware presence
  ping**, with no bespoke timer (gosx#216). `data-gosx-heartbeat`, on an
  element or on `body` itself, names a same-origin endpoint;
  `data-gosx-heartbeat-interval` sets the period, the same whole-second
  or whole-minute grammar `data-gosx-revalidate-interval` accepts. The
  runtime sends a same-origin `GET`, with credentials, on that interval
  while the document is visible: it pauses entirely while hidden, fires
  one immediate catch-up ping on visibility return if a full interval
  elapsed while hidden, and never runs a second ping while one is
  already in flight. Both a network failure and a non-2xx response are
  silent.
### Fixed: minify the embedded navigation runtime script

- **The inline navigation runtime now ships minified, not raw** (gosx#221).
  the framework-owned navigation runtime writes straight into every page's
  `<head>`. Its two sources, `client/runtime/host/compatibility.ts` and
  `client/runtime/host/navigation.ts`, grew to about 198 KB raw across
  gosx#212 through gosx#216, which pushed `/docs/getting-started` past the
  perf-budget ceiling (`js_total_kb` 1617 KB against 1550 KB).
  `cmd/buildbootstrap` now builds a committed artifact,
  `client/runtime/host/navigation-runtime.min.js`, from those two sources
  with esbuild (already a `cmd/buildbootstrap` dependency; no new
  dependency reaches the `gosx` module). `navigation_asset.go` embeds that
  artifact instead of the raw sources. The minified artifact is about
  63 KB, a 68% cut. `cmd/buildbootstrap --check` now also verifies this
  artifact and fails the build when it drifts from its sources.
  Regenerate it with `go generate ./client/runtime/host` or
  `make build-bootstrap`.

## v0.46.0 (2026-08-17)

### Added: countdown urgency tiers, synthesized audio cues, and an attention watcher

- **`data-gosx-countdown-warn` now takes a comma-separated list of
  `threshold:class` pairs** (gosx#213), for example
  `"30s:is-warn,10s:is-critical"`. Each tier toggles its own class
  independently, at or below its own threshold, recomputed every tick — a
  countdown that resets to a later target re-arms every tier for free.
  This replaces the old single-duration form that always toggled one
  fixed class (`gosx-countdown--warn`); a bare duration with no class is
  no longer valid. `NavigationCountdownWarnClass` is removed from
  `server/navigation_contract.go`.
- **`data-gosx-countdown-cue` plays a short synthesized WebAudio tone**
  the first time the remaining time crosses at or below a threshold, using
  the same comma-separated `threshold:cue` pair grammar, with a cue name
  from a fixed, tiny vocabulary: `"beep"` or `"chime"`. Every tone is
  synthesized — there are no audio asset files. The runtime shares one
  `AudioContext` for the whole page, constructed on the visitor's first
  pointerdown or keydown and never before, so a threshold crossed before
  that first gesture stays silent. Each threshold fires its cue exactly
  once per downward crossing, and a countdown that resets re-arms it.
- **`data-gosx-watch` declares a condition over one of its own attributes**
  (gosx#214): `"<attrName>=<value>"` compares that attribute's live value
  against a literal, or against another element's trimmed text content
  (`"<attrName>=@<selector>"`) or named attribute
  (`"<attrName>=@<selector>[<attrName>]"`). `data-gosx-watch-effect`
  declares a comma-separated effect list run on a false-to-true
  transition: `"class:<name>"` (optionally targeting another element with
  `"class:<name>@<selector>"`) and `"title"` (flashing `document.title`
  with the message from `data-gosx-watch-title`, until window focus or
  the condition clears) are level-tied and re-evaluated on every rescan;
  `"cue:<name>"` shares the countdown cue machinery above and is
  edge-triggered, firing exactly once per false-to-true transition. A
  watch condition is evaluated at page boot and after every soft
  navigation or revalidation swap — the same rescan lifecycle
  `data-gosx-countdown` follows — not through a live DOM observer.
  Cross-swap transition memory is keyed by the watch element's `id` when
  it has one, or by its position among `data-gosx-watch` elements in
  document order otherwise; a watcher with no `id` whose position can
  shift between renders can have its memory misattributed.
- **`gosx check` now rejects a static `data-gosx-countdown-warn` or
  `data-gosx-countdown-cue` value outside the threshold:token pairs
  grammar, a static `data-gosx-watch` value with no `"="`, and a static
  `data-gosx-watch-effect` value with an unrecognized token**, before the
  page ever serves.
## v0.45.2 (2026-08-17)

### Fixed: a WebGL scene stayed dead after an unrecovered context loss

- **The render watchdog now rebuilds WebGL renderers.** Chrome does not
  guarantee `webglcontextrestored` after an involuntary context loss; a page
  is expected to rebuild on its own. Scene3D waited for the event forever.
  Two paths ended permanently degraded:
  - The "lost" stub renderer stayed installed with a black canvas.
  - The loss ladder swapped in the Canvas2D stand-in on a replacement canvas
    (a context-tainted canvas cannot hand back a 2d context), which detached
    the original canvas's listeners — so a later restored event had no
    audience, and nothing retried WebGL.
  The watchdog poll now retries a real WebGL renderer for WebGL-preferring
  scenes stuck on the "lost" stub or the Canvas2D stand-in: capped at 4
  attempts with 4s→32s backoff, spent only while the tab is visible and the
  scene can render. A still-lost context on the current canvas forces the
  replacement-canvas path — building on a lost context would "succeed" into
  a renderer that draws nothing. Also recovers a transient failure of the
  INITIAL WebGL context creation, which used to settle on Canvas2D for the
  life of the page.
- Observed in production as the m31labs.dev content-route starfield loading
  into a dead background that never came back without a hard reload.

## v0.45.1 (2026-08-17)

### Fixed: the WebGPU render watchdog counted hidden-tab time as a stall

- **Hidden time resets the stall baseline.** A hidden tab stalls
  requestAnimationFrame by design, and the watchdog's own poll interval is
  throttled while hidden. Counting that time toward the 6.5s stall threshold
  meant a tab return could fire the watchdog before the first resumed frame
  presented — swapping in a fresh renderer and replaying the scene's entry
  reveal from opacity zero. Observed in production as the m31labs galaxy
  cyclically "re-loading" on every return to the tab. A genuine stall must
  now accumulate entirely while the tab is visible; real visible-tab stalls
  still recover exactly as before, pinned by a new backend-selection test.

## v0.45.0 (2026-08-16)

The module graph goes pure. gosx ships no wasm runtimes and no FFI shims:
the wazero-backed WebP encoder leaves the tree, replaced by a pluggable
encoder registry on imagepipe (JPEG and PNG stay built in), and a
regression test keeps foreign runtimes out of the graph permanently. A
pure-Go VP8 encoder is in development as its own constellation project
(m31labs.dev/tqwebp) and will fill the registry when it lands.

### Remove the WebP encoder dependency: no wasm runtime, no FFI shim

gosx ships no wasm runtimes and no FFI shims. WebP encoding is now an
external-encoder extension point, not a built-in dependency. This policy
also covers every future codec: a foreign runtime or an FFI shim does not
enter this module's build graph for one, ever, by default.

- **`imagepipe` no longer depends on `github.com/gen2brain/webp`.** That
  package pulled in `tetratelabs/wazero` (a wasm runtime) and
  `ebitengine/purego` (an FFI shim) as transitive dependencies. Neither
  module now appears anywhere in `go mod graph`; a new repo-root test,
  `TestModuleGraphExcludesForeignRuntimes`, checks this on every run.
- **`imagepipe.Encode` builds in only JPEG and PNG.** A new
  `imagepipe.Encoder` interface, together with `imagepipe.RegisterEncoder`
  and `imagepipe.EncoderRegistered`, adds any other output format —
  including WebP — as an opt-in registration, not a built-in. `Encode`
  returns a clear error for a format with no registered `Encoder`; the
  error names `RegisterEncoder` as the way to add one.
- **The WebP decoder stays.** `golang.org/x/image/webp` is a `golang.org`
  module: pure Go, decode-only, with no wasm runtime and no FFI shim. A
  project's existing WebP source images still probe, decode, and resize
  the same way they always did.
- **`gosx build`'s image variant stage generates native-format ladders by
  default.** A JPEG source now gets a JPEG ladder; a PNG source gets a PNG
  ladder. `cmd/gosx` registers no WebP `Encoder` in-tree, so a stock build
  produces no WebP variant at all. A project that registers its own WebP
  `Encoder` before the build stage runs gets WebP variants back
  automatically, with no change to `cmd/gosx` itself.
- **The `<Image>` renderer keeps working with no WebP variant present.** A
  manifest entry that carries only native-format variants renders a plain
  `<img>` with a real `srcset` — never a `<picture>` wrapped around an
  empty WebP `<source>`.
- **`strictcheck` still rejects `format="webp"`, with an honest message.**
  The check-time and render-time messages both name the real cause — gosx
  ships no built-in WebP encoder — and point at
  `imagepipe.RegisterEncoder` as the extension point, instead of treating
  `webp` as just another unrecognized format string.
- **The `gosx` CLI binary shrinks by roughly 2.9 to 3.6 MB**, depending on
  link flags (measured against v0.44.0 with `go build`: 63,240,864 bytes
  before this change, 59,485,208 bytes after; stripped with `-ldflags
  "-s -w"`: 50,411,880 bytes before, 47,386,889 bytes after).

## v0.44.0 (2026-08-16)

Images become a first-class citizen, and the fail-open hunt reaches the
renderer's corners. The <Image> builtin gains a check-time contract (alt
required, local files probed for intrinsic dimensions, external sources
declare theirs) and manifest-driven <picture> output with build-time WebP
variants from the new imagepipe package. Actions gain first-class file
uploads with a configurable body cap. Renderer output is now deterministic
(sorted attribute emission, twice over), spread map keys cannot smuggle
attributes, Mount routes populate path wildcards, and the last hop-0
selector deferrals fail closed.

### `<Image>`: a check-time contract and `<picture>` output (gosx#201)

- **`strictcheck` gains a check-time `<Image>` contract, on top of the
  #199/#200 pipeline.** `validateImageContract` runs beside
  `validateStrictRenderEntries` in `runBuiltinChecks`, before the
  `packageHasStrict` early return — the same placement, for the same
  reason: the real consumer surface (gridiron-2000) compiles as legacy
  syntax, so a check placed after that return would never run for it.
  Four rules, each independently testable:
  - Missing or empty `alt` errors.
  - A local (root-relative) static `src` naming no readable image file
    under `public/` errors. The check reads the file with
    `imagepipe.Probe` (SVG is checked for existence only, since gosx never
    optimizes SVG), the same way the renderer will at request time.
  - An external (`http`/`https`, or protocol-relative `//`) or dynamic
    (non-literal, or unresolvable through a spread) `src` missing an
    explicit `width` or `height` errors. A local `src` needs neither: the
    renderer injects intrinsic (or ladder-derived) dimensions
    automatically — the one step next/image still asks an author to
    perform, deleted for a local, build-time-known source.
  - A `format` value outside the producible set errors, reusing
    `server.ValidateProducibleImageFormat`'s exact allowlist and message
    (newly exported for this purpose) so check-time and render-time can
    never disagree.
  - A node carrying a spread attribute (`{...props}`) is exempt from the
    alt and dimension requirements by name: the spread might supply
    either in a way this check cannot see (the real, already-tested
    `route/filesystem_test.go` fixture pattern this exception exists to
    keep passing).
- **`route`'s file-router `<Image>` builtin now emits a manifest-backed
  `<picture>` when gosx build has generated variants for its `src`.** A
  new `route/image_picture.go` reads `buildmanifest.Manifest.Images`
  through a new `server.LookupImageManifestAsset` (a process-global lookup
  an `App` registers on `Build()`, mirroring the existing "local"
  `ImageResolver` registry's convention) and, when variants exist, emits a
  WebP `<source>` with `srcset`+`sizes` and an `<img>` fallback in the
  source's own format with its own `srcset`, injected width/height
  (intrinsic by default; an explicit `width` or `height` derives the
  other proportionally; both explicit wins verbatim), `loading="lazy"
  decoding="async"`, and priority flipping to `eager`+`fetchpriority="high"`
  per #199's existing semantics. A WebP-native source (no redundant
  same-format fallback ever exists for one) renders a plain `<img>`, no
  `<picture>` wrapper. **This is new behavior for the `<Image>` JSX tag
  only** — `server.Image`, the Go helper a `page.server.go` file calls
  directly, keeps its existing single-`<img>` contract unchanged.
  - **Fails open, never blocks a render.** No manifest registered (dev
    mode with no prior `gosx build`), no entry for this `src`, or an
    explicit `Format`/`Quality` prop naming an encode parameter a
    pre-built variant cannot honor — every one of these falls straight
    through, unmodified, to the existing #199-fixed `server.Image` path
    (the runtime optimizer URL, or plain passthrough). A page under
    active development always renders.
- **`<Image>` is rejected inside island components, not silently
  downgraded to a plain `<img>`.** `ir/island.go`'s `islandElementAlias`
  no longer maps `"Image"` to `"img"`; `LowerIsland` now returns a
  dedicated error, and `ir.Validate`'s
  `unsupportedIslandComponentDiagnostic` reports the same message as a
  `Diagnostic` — reachable from `gosx.Compile` itself (see `compile.go`),
  so the rejection surfaces at check time, before `strictcheck` or any
  other stage even sees the program. One tag name must not mean two
  contracts: an island re-renders client-side from its own program and
  cannot rebuild `<Image>`'s manifest-driven `<picture>` markup without
  shipping the whole manifest to the client — out of scope this release.
  The message points at the escape hatch: a plain `<img>` inside the
  island, with `width` and `height` set explicitly.
- **Docs.** The images docs page
  (`examples/gosx-docs/app/docs/images/`) gains a `<Image>` builtin
  section stating the local/external rule plainly: external images are
  never proxied or resized this release, and require explicit `width` and
  `height`. The page's own responsive example previously omitted
  `Height`, leaving the emitted `<img>` with no `height` attribute at
  all — a layout-shift-prone example this fix corrects, in both the code
  sample and the live rendered image.
- New tests: `strictcheck/image_test.go` (accept/reject tables covering
  every rule and exact message, plus an island-nested `<Image>`
  end-to-end through `CheckFile`), `route/image_picture_test.go`
  (`<picture>` markup shape, the no-manifest and explicit-format/quality
  fallbacks, priority semantics, external `src`, extra-attribute
  placement), and `ir/island_test.go` /
  `TestValidateIslandRejectsImage` (the island rejection, at both the
  `ir.Validate` and `LowerIsland` layers).

### Strict components: `<Each of>` and tier-1 spread-forward hop-0 fields now fail closed (gosx#206)

- **`resolveStrictEachSourceType` no longer defers a hop-0 unknown field
  on an `<Each of>` loop source.** Before the fix, `gosx.Compile` accepted
  a promoted or unexported field used as a loop source with no
  diagnostic. The function returned `""` for the unresolved element type,
  so the transpiled loop callback fell back to an `any`-typed binding.
  Every field read on the loop variable then failed the later `go build`
  of the generated program with a confusing `row.Label undefined (type
  any has no field or method Label)`, not a clear gosx diagnostic — the
  same file-renderer/generated-Go divergence class gosx#195 fixed for a
  direct props read. The lowerer now reports the field at `gosx.Compile`
  time, with the same B1-style message: `struct %s declares no visible
  field %s; promoted, unexported, and unknown fields cannot cross the
  file renderer boundary`.
- **`resolveStrictSpreadForwardType` no longer defers a hop-0 unknown
  field on a tier-1 (`{...props.Field}`) spread-forward source.** Every
  reachable spread-forward read is also a tier-1 spread call, so
  `validateStrictToStrictSpreadCall`'s own type check already rejected a
  promoted or unexported source with a generic "is not renderable"
  diagnostic — this deferral never let the component compile clean. It
  did leave the function silently reporting nothing of its own for a
  shape the B1-style message exists to name. It now names the field too,
  so the diagnostic no longer depends on a sibling check.
- Both functions carried the identical `case strictHopUnknownField:
  return` gosx#195 removed from `resolveStrictSelectorPath` — gosx#195's
  own scope note named them as the remaining deferral. Doc comments on
  `strictHopUnknownField`, `walkStrictHops`, and `strictHopMessage` are
  corrected: every `walkStrictHops` caller now reports a hop-0 unknown
  field; none defer to the package checker.
- New tests cover both field shapes at both positions:
  - `TestCompileStrictEachRejectsPromotedSourceHopZeroField`
  - `TestCompileStrictEachRejectsUnexportedSourceHopZeroField`
  - `TestCompileStrictSpreadForwardRejectsPromotedSourceHopZeroField`
  - `TestCompileStrictSpreadForwardRejectsUnexportedSourceHopZeroField`
  - `TestStrictcheckRejectsPromotedEachSourceHopZeroField` and
    `TestStrictcheckRejectsUnexportedEachSourceHopZeroField`
    (real-Go-compiler-backed)
  - `TestStrictcheckRejectsPromotedSpreadForwardSourceHopZeroField` and
    `TestStrictcheckRejectsUnexportedSpreadForwardSourceHopZeroField`
    (real-Go-compiler-backed)

  Fixes #206.

### `route`: engine-mount attribute order is now deterministic (gosx#204)

- **`island.Renderer.RenderEngine` no longer emits `data-gosx-engine-*`
  mount attributes in Go's randomized map order.** `RenderEngine` iterated
  `cfg.MountAttrs` (a `map[string]any` `engineComponentProps`, in
  `route/fileprogram.go`, builds from a component's static attributes and
  spread props) directly when writing the mount `<div>`'s attributes. Two
  renders of the same `<Scene3D>` or `<Surface>` tag could emit the same
  attributes in a different order — the same class of bug gosx#188 fixed
  for `defaultRenderedComponent`, in the engine-mount path instead of the
  unresolved-component-reference fallback. Attribute names now sort
  before emission, mirroring gosx#188's fix exactly. Output is
  byte-identical across repeated exports.
- `route/corpus_determinism_test.go`'s existing corpus test cannot reach
  this path: `RenderProgramComponent`'s bare env leaves `renderEngine`
  nil, so every engine tag in the corpus degrades to its DOM fallback. A
  new test, `TestScene3DMountAttrsRenderDeterministically`, renders a
  Scene3D page through `DefaultFileRenderer` — the file-based path `gosx
  export` drives — twenty times and byte-compares every render against
  the first.

  Fixes #204.

### Added: build-time image variant pipeline (`imagepipe`)

- **A new build-only package, `m31labs.dev/gosx/imagepipe`, probes,
  resizes, and encodes responsive image variants.** `Probe` reads
  intrinsic dimensions through `image.DecodeConfig` (JPEG, PNG, GIF, and
  WebP, the last via a blank import of `golang.org/x/image/webp`).
  `Resize` scales with `golang.org/x/image/draw`'s Catmull-Rom
  resampler — the same one `server/image.go`'s request-time optimizer
  uses — and refuses to upscale. `Encode` writes WebP (lossy, via
  `github.com/gen2brain/webp`, libwebp under wazero), JPEG, or PNG.
  `Ladder` caps `server.AutoImageWidths`' candidate widths at a source's
  own intrinsic width, matching what the runtime `<img>` srcset already
  asks for. `Process` ties every stage together for one source path.
  Refs #200.
- **`github.com/gen2brain/webp` is pinned to v0.5.5, not v0.6.x.**
  v0.6.x's 2.69 MB wasm2go-transpiled source drives the arm64 Go
  compiler to 14.4 GB resident and an OOM kill; v0.5.5 cross-compiles to
  linux/arm64, darwin/arm64, windows/amd64, and js/wasm in roughly 5s
  each under 235 MB. Hugo made the same wazero call
  (`internal/warpc`). The only new transitive dependencies are
  `github.com/tetratelabs/wazero` (the WASM runtime) and
  `github.com/ebitengine/purego` (the encoder's optional dynamic-library
  fast path).
- **`buildmanifest.Manifest` grows an `Images` bucket.** Each
  `ImageAsset` records a source image's root-relative public URL and
  intrinsic width/height, plus one hashed `ImageVariantAsset` per
  (width, format) rung `gosx build` generated. The field is additive —
  `json:"images,omitempty"` — so a manifest written before this change
  decodes with `Images == nil`. `Manifest.ImageVariant` looks up a
  variant by source, width, and format (an empty format defaults to
  `"webp"`).
- **`gosx build` generates variants for every image under `public/`.**
  The new stage runs beside the existing `public/` copy in
  `stageDeploymentBundle`: it walks `public/`, resizes each image down
  its own `AutoImageWidths`-derived ladder (never past its intrinsic
  width), encodes WebP plus the source's native format at every rung,
  and writes the hashed results into `dist/assets/images` through the
  same `writeHashedWithoutCompressedSidecars` helper every other build
  output already uses — gzip/brotli sidecars would waste build time
  recompressing already-compressed image bytes. A source `gosx build`
  cannot probe is skipped with a warning, not a failed build.
- **Static exports serve real image variants instead of the original
  file repeated at every width.** During `GOSX_STATIC_EXPORT=1`,
  `server`'s image resolver now looks up a matching build-time variant
  in the already-loaded `buildmanifest.Manifest.Images` bucket before
  falling back to its previous passthrough behavior. This is a pure
  addition — the previous passthrough function is unmodified and still
  the fallback — reading only plain manifest data, never `imagepipe` or
  its encoder.
- **`server` still never imports `imagepipe` or its WebP encoder.**
  Every gosx app imports `server`; the encoder measured roughly 4.2 MB
  added to a linked `cmd/gosx` binary, a cost a deployed application
  binary must never pay for a build-time-only feature.
  `TestServerPackageTreeNeverImportsImagepipe` (repo root) enforces the
  boundary with a `go list -json` direct-import check over the `server`
  package tree, mirroring gsxmail's `structural_isolation_test.go`
  pattern for the same kind of encoder/render-path boundary.

### Strict components: props-root hop-0 promoted and unexported fields now fail closed (gosx#195)

- **`resolveStrictSelectorPath` no longer defers a hop-0 unknown field on
  the props root.** The generated check program compiles in the same
  package as the `.gsx` file, so Go resolved a promoted or unexported
  props field there without complaint. The component compiled, checked
  clean, and rendered differently between the map-backed file renderer
  and the generated Go. The lowerer now reports the field with the same
  B1-style message an `<Each>` binding root already used (gosx#182/#184):
  `struct %s declares no visible field %s; promoted, unexported, and
  unknown fields cannot cross the file renderer boundary`. Fixes #195.
- **The old deferral covered two cases; only one still needs it.**
  `validateStrictRenderedProps` already refuses a component when the
  props struct's schema is not declared in the same file, before it calls
  `resolveStrictSelectorPath` for any path. A genuinely absent field still
  fails at the package checker, as before. A promoted or unexported field
  on an already-known struct now fails at compile time, instead of
  passing silently.
- New tests cover both field shapes, plus an accept case for a legitimate
  direct field and a mixed read set:
  - `TestCompileStrictServerRejectsPromotedPropsHopZeroField`
  - `TestCompileStrictServerRejectsUnexportedPropsHopZeroField`
  - `TestCompileStrictServerAcceptsDirectScalarPropsHopZeroField`
  - `TestCompileStrictServerRejectsMixedValidAndPromotedPropsReads`
  - `TestStrictcheckRejectsPromotedPropsHopZeroField` and
    `TestStrictcheckRejectsUnexportedPropsHopZeroField`
    (real-Go-compiler-backed, mirroring
    `TestStrictcheckRejectsPromotedEachBindingHopZeroField`)
- **Scope note.** This fix covers a direct props read
  (`resolveStrictSelectorPath`, including a concat or `<If cond>`
  operand). `resolveStrictEachSourceType` (an `<Each of>` loop source) and
  `resolveStrictSpreadForwardType` (an E2 spread source) still defer a
  hop-0 unknown props field the same old way. They share the same guard
  and the same latent gap; gosx#195 names only the direct-read case. A
  follow-up issue should track the other two. (Both now fail closed too;
  see gosx#206 above.)

### Fixes

- **`route`: deterministic attribute order for an unresolved component
  reference.** `defaultRenderedComponent` renders the
  `<div data-gosx-component="Tag" ...>` fallback for a `<Component/>`
  reference gosx does not resolve locally. It iterated its attribute map
  in Go's randomized map order. Two renders of the same compiled program
  could emit the same attributes in a different order. This broke
  byte-identity goldens and churned HTTP caches and ETags on unchanged
  content. Attribute names now sort before emission. Output is
  byte-identical across repeated renders. Fixes #188.
- **`route`: drop an attribute name smuggled through a `{...spread}` map
  key.** `html.EscapeString` does not escape a space or an `=`. A spread
  map key such as `x onmouseover=alert(1) y` rendered as three attributes —
  `x`, `onmouseover=alert(1)`, and `y` — from one map entry, because
  `normalizeFileAttrName` only trimmed whitespace and mapped `className`
  to `class`. Every `{...spread}` call site now validates each key with
  `validRenderAttrName`, the same helper #185's render-profile
  `AttrWriter` path already uses, and drops an invalid key instead of
  emitting it. This is inert, not fail-closed: the render-profile path
  still fails closed on an invalid name, because a profile is trusted
  code and a bad name there is a bug in it. A spread commonly carries
  request or database data an author never wrote. One bad key must not
  fail an otherwise-valid render. Fixes #189.

### Added: first-class file uploads through the action layer

- **`ctx.Files(name)` and `ctx.File(name)` read uploaded files from an
  action request.** Before this, an uploaded file sat in
  `req.MultipartForm` behind `ctx.Request`, and every consumer wrote the
  same lookup by hand. `Files` returns `[]*multipart.FileHeader` for a
  form field name. `File` returns the first header, or nil. Both stay
  nil-safe: a non-multipart request, a nil `Context`, or an absent field
  name all return nil. Fixes #187.
- **The 1 MiB action body cap is now configurable.** `ServeHandler`
  keeps the 1 MiB default. A caller with a larger upload calls the new
  `ServeHandlerWithOptions(w, req, handler, ServeHandlerOptions{MaxBodyBytes: n})`
  instead. `route.FileModuleOptions.MaxActionBodyBytes` carries the same
  cap through file-routed actions registered with
  `route.RegisterFileModuleHere` and its sibling constructors, so a
  consumer raises the limit per module without touching the action
  package directly. An oversized request still fails with 413 through
  `http.MaxBytesReader` semantics, never a silent truncation.
- **A pinned test proves the navigation runtime's managed form
  submission already carries a selected file.** `serializeForm()`
  builds a real `FormData` from the form element and passes it straight
  through to `fetch` as the request body, with no intermediate
  stringification. The first consumer of this ask, gridiron-2000's team
  avatar upload, needed the accessor and the raised cap. The runtime
  half of the ask needed only this test.

### Fixed

- **`App.Mount` now populates named path wildcards.** A mounted pattern
  with a wildcard segment, for example `GET /avatars/{teamID}`, dispatched
  through `(*http.ServeMux).Handler(r)`, which the stdlib documents as
  never populating `r.PathValue` — every wildcard silently read back as
  the empty string. The dispatcher now serves a matched mount through
  `mux.ServeHTTP`, which runs the same lookup internally and sets the
  wildcard values on the request before the handler runs. Detecting a
  non-match still uses `Handler(r)`, so an unmounted request falls through
  to the page router exactly as before. Non-wildcard mounts, subtree
  mounts, and the 404 fall-through keep their existing behavior. Refs
  #194.
- **`<Image priority />` and `<Image responsive />` now reach
  `server.ImageProps` instead of leaking as literal HTML attributes.**
  The file-program renderer's consumed-attribute set for `<Image>`
  omitted `priority` and `responsive`, so both fell through to
  `imageExtraAttrs` and rendered as bare `priority`/`responsive`
  attributes on the `<img>` tag. `priority` never flipped
  `loading="eager"` or `fetchpriority="high"`; `responsive` never
  triggered the automatic width ladder or the `sizes="100vw"` default.
  Both attributes now wire into `ImageProps.Priority` and
  `ImageProps.Responsive` and no longer appear in the rendered markup.
  Refs #199.
- **A responsive `<Image>` srcset no longer distorts every entry
  narrower than the full box.** The srcset ladder copied
  `ImageProps.Height` into every candidate width, so a 320w entry cut
  from a 1200x800 source requested a literal 320x800 variant instead of
  a proportional one. Ladder entries now carry width only; height
  derives proportionally at request time. The `<img>` tag's own
  `width`/`height` attributes are unaffected. Refs #199.
- **`Image` rejects an output format the optimizer handler cannot
  produce at render time, not at request time.** `format="webp"`
  previously rendered a `fmt=webp` URL that only failed once a browser
  requested it, since the handler allows only jpeg, png, and gif as
  output. `Image` now validates `Format` against that same allowlist
  before it builds any URL and panics with a clear message on a bad
  value, so the mistake surfaces at render time. Refs #199.
- **The image optimizer's error responses no longer leak the host
  filesystem path.** A missing or unreadable source wrapped the
  resolved absolute path in the `os.Open`/`os.Stat` error and wrote it
  straight into the HTTP response body. The handler now returns a
  generic message (`image not found` or `image optimizer failed to
  process image`) and logs the real error, path included, through
  `server.Logger()`. Refs #199.
- **The image optimizer decodes WebP sources and resizes them.**
  `golang.org/x/image/webp` is now blank-imported, registering the
  decoder with the standard `image` package, so `image.Decode` and
  `image.DecodeConfig` both handle `.webp` sources. `.webp` is added to
  the optimizer's resize-eligible extensions. WebP still has no Go
  encoder, so a WebP source with no explicit `format` falls back to
  png output, the same way a gif source already does; `format="webp"`
  stays rejected as an output format. Refs #199.

## v0.43.0 (2026-08-16)

The strict surface grows loops and spreads, and the runtime grows time. Seven
issues ship in this release: nested prop reads (#183), typed <Each> loops
(#182), spread props at strict call sites (#184), the declarative countdown
attribute (#178), an experimental render-profile hook (#185), an experimental
strictcheck extension point (#186), and the ir compatibility statement (#181).
Every extension keeps the house rule: fail closed at check time, re-prove at
the renderer boundary, and let the Go compiler backstop what it can.

### `strictcheck.Options.ExtraLints`: an extension point for third-party per-file lints (experimental)

- **`strictcheck` accepts registered third-party lints and reports their
  findings through its existing error channel.** A consumer such as
  gsxmail (an email-template lint catalog) previously had to run its own
  checker beside `gosx check` in CI — two commands, two diagnostic
  streams. `Options.ExtraLints []strictcheck.Lint` now lets a consumer
  pass its own per-file checks straight into `CheckFile`, `CheckPackage`,
  and `CheckTree`; their diagnostics come back on the same `error` as
  strictcheck's own findings, one channel end to end. Refs #186.
- **EXPERIMENTAL, library-level, in-process only.** There is no plugin
  loading, no CLI flag, and no global registry: a consumer imports
  `strictcheck`, builds `[]strictcheck.Lint` values, and passes them
  through `Options` on every call. **The shipped `gosx` binary cannot
  register a lint** — this is a library API only a Go program that
  imports `strictcheck` directly can use; `gosx check` on the command line
  gets no new rules from this. `Lint.Check` receives a `LintFile` (the
  file path and its compiled `*ir.Program`) and a `report` sink; a panic
  inside `Check` is recovered and turned into one diagnostic naming the
  lint rather than crashing the check run, and checking continues over
  the remaining files and lints. The shape may still change in a later
  minor version; pin an exact gosx version until it settles.
- **Honest limits, today.** A `Lint`'s position granularity is
  element-level: `ir.Attr` carries no `Span`, so a finding about one
  attribute is reported at its owning element's position, not the
  attribute's own. CSS-declaration positions and rendered-output rules
  (an EM-style catalog's EM101–EM103, EM120/EM121, for example) are out
  of scope — this extension point sees the compiled `*ir.Program`, not
  rendered HTML or CSS. Props typing is strict-syntax-only; a legacy
  component's props stay untyped `any`. Roughly two thirds of an
  EM-style catalog fits what this extension point can see today.
- **`ir.Diagnostic` gains an additive `Code` field** so a third-party
  lint's own rule codes (for example `EM001`) surface distinctly in the
  shared diagnostic stream. Every built-in gosx and strictcheck diagnostic
  leaves `Code` empty, and `Diagnostic.String()` only changes output when
  `Code` is set, so existing callers see no difference. This field is
  additive for a caller that builds an `ir.Diagnostic` with a keyed struct
  literal (`ir.Diagnostic{Span: ..., Message: ...}`, the only form gosx
  itself uses); it is source-breaking for a positional literal
  (`ir.Diagnostic{span, msg, hint}` with no field names), since the field
  count changed.
- **`ir.Diagnostic.String()` now prints a `Span.File` prefix when
  `Span.File` is set** (`path:line:col: ...` instead of `line:col: ...`),
  so a multi-file check run can attribute each finding to its file. Every
  built-in gosx and strictcheck diagnostic still leaves `Span.File` empty
  and is unaffected; a third-party `Lint` finding gets its file filled in
  automatically when it leaves `Span.File` unset.
- Registering no lints (the field left absent, set to `nil`, or set to an
  empty slice) leaves `strictcheck`'s behavior byte-for-byte identical to
  a build with no extension point at all.

### `route`: an EXPERIMENTAL render-profile hook (gosx#185)

- **`route.RenderProfile`, `RenderAttr`, `AttrWriter`, and `RenderProfileError`
  are new, and marked EXPERIMENTAL.** A profile installs an attribute-writer
  hook plus a pre-render validation pass on `RenderProgramComponent`, via a
  new `Profile *RenderProfile` field on `ProgramRenderEnv`. This is the
  Architecture C convergence path named in the gsxmail design spec (§5, §14
  U5): a downstream renderer that needs a different HTML dialect — for
  example an email target that swaps classes for inline styles and rejects
  `<script>` — can now do so through this hook instead of owning a full
  writer over `ir.Program`. Following the `ir` package's compatibility
  policy below, this surface may change or be removed in a future minor
  release; pin an exact gosx version if you depend on it directly.
- **`AttrWriter` runs once per rendered element**, after `{expr}` attributes
  evaluate, `{...spread}` attributes expand and flatten, and any managed-form
  shorthand attribute is removed — the hook never sees the shorthand itself,
  or the runtime-contract attributes it expands into — and before HTML
  escaping. It receives the tag name and the element's resolved attributes
  (`[]RenderAttr`) and returns the attributes to emit: change a `Value` to
  rewrite one, omit an entry to veto it, or append a new `RenderAttr` to add
  one.
- **`AttrWriter` cannot weaken the gosx#179 managed-form runtime contract.**
  A hook may see an author-written copy of a contract attribute
  (`data-gosx-form` and its `-state`/`-mode`/`-project` variants, the
  client-runtime `-form-error-describedby` attribute, the shared
  `-enhance`/`-enhance-layer`/`-fallback` attributes, and the
  `data-gosx-managed` shorthand), but the renderer discards any add, change,
  or removal its returned copy makes to one of those names and restores the
  original, then computes the contract's own presence check from that same
  reconciled list — a vetoing profile can no longer make a contract
  attribute disappear from the output, and an appending profile can no
  longer make its own forged copy render ahead of, or instead of, the real
  one.
- **A returned attribute `Name` is validated.** `html.EscapeString` does not
  escape a space or an `=`, so an `AttrWriter` that returned, for example,
  `RenderAttr{Name: "x onmouseover=alert(1) y"}` could smuggle three
  attributes past one `Name` field. A `Name` that is empty, whitespace-only,
  or contains a character that would end an HTML5 attribute-name token early
  now fails the whole render with a `*RenderProfileError` naming the
  offending tag and `Name`, instead of being escaped and emitted as-is. The
  identical hole in `{...spread}`'s attribute-name path is a separate,
  already-filed issue (gosx#189), not fixed by this change.
- **Escaping cannot be bypassed through the hook.** `RenderAttr` is a plain
  `{Name, Value, Boolean}` value type with no raw-HTML or pre-escaped
  variant; the renderer escapes every returned `Name` and `Value`
  unconditionally, after `AttrWriter` runs, so nothing a profile returns can
  reach output unescaped.
- **`AttrWriter` reaches every plain element, nested component's own
  elements, `If`/`Show`/`When` subtree, and `Each`/`For` iteration — it does
  NOT reach a builtin component's own markup** (`Link`'s `<a>`, `Image`'s
  `<img>`, and every other builtin), **an unknown, engine, or bound
  component's markup** (rendered through `defaultRenderedComponent`, which
  emits the author's own attributes verbatim — this one is different in
  kind from the other builtins, since it has no escaping or contract logic
  of its own for the hook to stand in for), **an `ir.NodeRawHTML` node or a
  runtime `gosx.RawHTML` value** (both opaque strings `Validate` cannot see
  inside either, any more than `AttrWriter` can), **or an island subtree**
  (rendered by a separate renderer, through `ProgramRenderEnv.RenderIsland`).
  Only `RenderProgramComponent` sets this hook; a file-routed page or layout
  has no field to install one from.
- **`Validate` runs once per render, over the whole compiled `*ir.Program`,
  before any output is written** — including before the "component not
  found" check for the component this call names. A non-empty
  `[]ir.Diagnostic` return aborts the render: `RenderProgramComponent`
  returns a `*RenderProfileError` and an empty string, never partial HTML —
  the render is fail closed. `Validate` must not modify the program (the
  renderer may run concurrently over the same one), and it walks the WHOLE
  program, not only the component being rendered: a component this call
  never reaches still gets checked and can still refuse the render, which
  is both a safety net and a cost every render pays.
- **A panic inside `AttrWriter` or `Validate` is recovered**, and becomes an
  ordinary `*RenderProfileError` naming the hook, instead of crashing the
  calling process. A profile is trusted code, but a bug in it should fail
  one render closed, not the whole program.
- **A nil `*RenderProfile` reproduces today's rendering exactly, byte for
  byte**, and so does a non-nil `*RenderProfile{}` with both hooks left
  unset: every profile-aware branch is gated on a non-nil `AttrWriter` or
  `Validate` field specifically. Managed-form shorthand expansion, strict-
  component boundary checks, and text-node escaping all run unconditionally
  regardless of any profile.
- **Known gaps, left for a follow-up.** Fail-soft expression evaluation is
  unchanged: a missing key still renders empty with a nil error, so a
  profile cannot make evaluation itself fail closed. Builtins and unknown
  components bypass `AttrWriter` entirely (see the reach/no-reach list
  above). There is no text-node hook — a text twin needs its own walk to
  reach it. There is no node context passed to `AttrWriter` (parent,
  siblings, or ancestry), so a CSS-cascade-style inlining profile cannot see
  enough to compute one. Duplicate-attribute-name merging is the profile's
  own problem — `AttrWriter` does no by-name merging on its return, the same
  as two `ir.Attr`s sharing a name today; the shipped "email-ish" demo in
  `route/renderprofile_test.go` now merges a class-derived style declaration
  into any style attribute already on the element, rather than emitting two,
  since that demo is the example people are expected to copy. There is no
  diagnostic severity — every `Validate` diagnostic is fatal to the render,
  there is no warn-and-continue tier.
- **What the two hooks measurably cover, in gsx-email-spec.md's own
  diagnostic vocabulary:** `Validate` covers the EM001-EM006 and EM020-EM033
  shape checks with usable spans; `AttrWriter` covers EM004,
  EM110-EM112, and role-injection detection for plain elements.

### Added: a declarative countdown attribute for the enhancer layer

- **`data-gosx-countdown="<RFC3339 instant>"` renders a live countdown
  with no bespoke JavaScript.** Write the element's initial text (or each
  segment's initial value) yourself, so the page shows a correct value
  even with no JavaScript at all. The runtime takes over at the first
  1-second tick after the page loads. To compute that initial text from
  the server's own clock instead of a hand-typed guess, format it in the
  page's loader and render the result as the element's text — see the
  runtime guide's declarative countdown section for the recipe. One
  shared 1-second timer drives every countdown on the page. The timer is
  generation-guarded across navigations, the same way the revalidate poll
  is. Fixes #178.
- Two render modes are available:
  - **Compact.** `data-gosx-countdown-format="dhms"` or `"mm:ss"` on the
    countdown element itself. The runtime writes the element's own text.
  - **Segment.** A child element carries
    `data-gosx-countdown-segment="days"`, `"hours"`, `"minutes"`, or
    `"seconds"`. The runtime fills only that child's text. The app owns
    the surrounding markup. A segment set missing one or more of the four
    names still renders, but each present segment shows only its own
    remainder modulo its own unit (a seconds-only segment on a 5 minute
    countdown shows "59", not "299") — the runtime logs one console
    warning for an incomplete set.
- `data-gosx-countdown-warn="30s"` adds the class `gosx-countdown--warn`
  once the remaining time drops to the threshold or below. This is a
  small declarative duration subset, not a general Go duration parser:
  whole hour/minute/second components combined in one value, such as
  `"30s"` or `"1m30s"`, or a bare non-negative integer as whole seconds.
- `data-gosx-countdown-then="revalidate"` fires one revalidation of the
  page's revalidate root the first time the countdown reaches zero. It
  never fires a second time, and it does nothing while the page has no
  active revalidation poll (no `data-gosx-revalidate-interval` element,
  or one whose value failed validation).
- The countdown clamps a passed target to zero. It never shows a
  negative value or the text "NaN".
- `gosx check` now rejects a static `data-gosx-countdown` value that is
  not a valid RFC3339 instant, a static `data-gosx-countdown-format`
  value outside `"dhms"` and `"mm:ss"`, a static
  `data-gosx-countdown-segment` value outside the four supported names, a
  static `data-gosx-countdown-warn` value outside the duration subset
  above, and a static `data-gosx-countdown-then` value other than
  `"revalidate"`. A dynamic expression value is exempt from this check.
  The runtime checks it at render time instead, and leaves the element
  untouched on a bad value.

### Strict components: typed `<Each>` loops and checked spread call sites

- **`<Each of={props.Field} as="row">` in a strict body.** A strict
  component may now loop, when the `of` source's declared type reads
  exactly `[]T` and `T` is a value struct declared in the same file. The
  binding (`row`) resolves selectors the same way `props` does, against
  `T`'s fields, up to three hops deep (`row.Stat.Label`), and composes
  with a concat operand and `<If cond>` under the same exact-type rules.
  An optional `index="i"` attribute binds the loop index as a plain
  `int`; it renders bare but admits no selector. `[]*T`, `[]string`,
  `map[K]V`, `[N]T` arrays, and a named slice type (`type Rows []T`) all
  fail closed with a diagnostic naming the field and its declared type.
  Fixes #182.
- **A strict call site may spread one value.** `<Callee {...source}>` is
  admitted at exactly one shape: a single spread attribute and nothing
  else. A strict caller's spread source must have a declared type,
  resolved against the caller's own schema, that is exactly the callee's
  props type — proved by the lowerer and the Go compiler, and emitted
  verbatim (`Callee(source)`) with zero synthesis. A legacy caller's
  single spread is provable only at the file-renderer boundary (legacy
  expressions carry no declared type); the boundary re-proves it
  structurally: the source must be a non-nil struct — never a
  `map[string]any`, which can omit a key where a typed call would supply
  a zero value — with every field the callee renders present at its
  exact declared type. Spread plus named attributes, and more than one
  spread, stay rejected at every call site. Fixes #184.
- **`ir.Component.PropsSlices`** records, per `<Each of>` loop-source
  read, the element struct name and the binding-relative fields the loop
  body reads with their leaf types — the render boundary's
  `requireStrictSliceValue` checks the runtime value's reflect *type*
  once per call (not once per element), so a well-typed slice's elements
  are all provably safe to select through. Additive; absent decodes to
  `nil` for a program serialized before this field existed, matching
  `ComponentSyntax` and `PropsPaths`' zero-value convention.
- **The cross-style call ban narrows in one direction.** A legacy body
  may now call a same-file strict component through the single-spread
  shape; every other legacy-to-strict shape, and every strict-to-legacy
  call regardless of shape, keep failing closed with their existing
  messages (the legacy-to-strict named-attributes message now names the
  supported spread spelling instead).
- **`internal/strictcomponent`'s validator functions gain scope-aware
  variants** (`ValidateServerExpressionScope`, `ServerSelectorPath`,
  `ServerExpressionRootedPaths`, `ServerConcatRootedPaths`,
  `ValidateServerCondExpressionScope`), admitting a selector rooted at an
  `<Each>` item binding alongside `props`. The pre-#182/#184 signatures
  remain as empty-scope wrappers and behave byte-identically to v0.42.2
  for every existing case.
- This closes issue #182 (gsxmail upstream ask U2's loop half) and #184
  (the gridiron-2000 adoption stall at zero spread-blocked components);
  together they convert RosterRow (`<Each>` body plus a legacy `{...player}`
  call), DraftTeam, and TeamMark (both call sites) end to end.

### Strict components: nested prop reads

- **`props.A.B` and `props.A.B.C` in strict expressions.** A strict
  component may now read a field through a same-file value struct, up to
  three fields deep: `props.Player.Name`, `props.Player.Team.City`. The
  rule is enforced at all three gates — the syntactic validator accepts a
  props-rooted field chain of any depth as a shape (`ServerPropPath`
  generalizes `ServerPropField`), the lowerer resolves each accepted path
  against the same-file struct schema and reports the three-hop cap there
  with full component context, and the generated check program proves
  every field exists with its declared Go type through the real Go
  compiler. The check program proves field existence and struct-literal
  types; it does not re-prove the renderer's own scalar-leaf rule (exact
  `string`, `bool`, integer, or floating-point builtins only) — the
  lowerer alone enforces that.
- **Pointer fields stay out of the strict surface.** A nested selector
  through a pointer intermediate (`*Player`) still fails closed: the
  map-backed file renderer dissolves a nil pointer to an empty string
  where generated Go would panic, so admitting pointers would let a
  strict component type-check one way and render another. Same for a
  struct this `.gsx` file does not declare, an embedded (promoted) field,
  and a chain deeper than three hops — each fails closed with a
  diagnostic naming the component and the exact selector.
- **The widened selector rule applies everywhere a selector is admitted.**
  A concat operand (`"player-" + props.Player.Name`) and an `<If
  cond={props.Player.Ready}>` selector both accept a nested path in this
  same change, with the same type rules (concat still requires an exact
  `string` leaf; `cond` still requires an exact `bool` leaf).
- **`ir.Component.PropsPaths`** carries the resolved leaf type for every
  nested read, alongside the existing `PropsFields`. It is additive and
  absent-decodes to `nil` for a program serialized before this field
  existed, matching `ComponentSyntax`'s zero-value convention — an
  existing `.gsx` file's projection and render output are unchanged.
- **The file renderer gained `requireStrictStructValue`**,
  `requireStrictScalarType`'s counterpart for a nested-selector root: it
  verifies an incoming struct is exactly the declared same-file type (not
  a pointer, not an anonymous struct, not a map) and that every path the
  component reads under it resolves to its declared scalar type, before
  the component's body observes the value.
- Re-audit of GitHub issue #171's motivating app: BoardRow now qualifies
  (nested `props.player.*` combined with the v0.42.0 concatenation
  extension), alongside TeamMark, RosterRow, and DraftTeam.
- **A `.gsx` file cannot forward a struct prop to a nested-read component
  yet.** Nested reads work today for a generated-Go caller and for a
  hand-built `ir.Program` that supplies the struct value directly. A
  strict `.gsx` parent cannot pass one:
  - it rejects rendering a struct-typed prop itself;
  - a legacy (non-strict) component cannot call a strict component at
    all; and
  - a strict entry point cannot bind root props at all (file routes have
    no way to supply one), so a struct prop cannot arrive from routing
    either.

  That composition — one `.gsx`-authored component forwarding another's
  struct prop — arrives with the spread work (#184).

### The `ir` package's compatibility contract is now written down

- **`ir` is documented as experimental while gosx is pre-1.0.** A
  breaking change to an exported `ir` type is called out in this
  changelog with a migration note; a consumer that compiles against `ir`
  directly (for example `gsxmail`, or any tool built against `ir` instead
  of gosx's higher-level entry points) should pin an exact gosx version
  rather than a version range. No behavior changes with this entry —
  it states the policy the project already followed.

## v0.42.3 (2026-08-16)

### Fixed: the adaptive frame budget ignored maxFrameRate

- **`cpuRAFBudgetMS` now honors the same key precedence as the frame
  limiter** (frameIntervalMS, then maxFrameRate, then maxFPS). It read only
  maxFPS, so a scene authored with `MaxFrameRate: 30` produced ~33.3ms rAF
  intervals by design and was judged against its 28ms adaptive target: every
  measured frame "missed budget", sustained-miss demotion fired within a
  second, and the quality ladder walked to the floor rung — re-partitioning
  point layers at every step. On the m31labs galaxy that staircase replayed
  after each rung reset and read as the gas bodies flickering; it survived
  three shader-side fixes because it was never the shader.

## v0.42.2 (2026-08-16)

### Fixed: the managed-form shorthand did not expand consistently across server render surfaces

- **`data-gosx-managed` now expands the same way on all three server
  render surfaces.** v0.42.0 added the shorthand and expanded it only in
  `RenderHTML`, the Go Node API path. A `.gsx`-authored form using the
  shorthand served unmanaged: the file-program renderer wrote form
  attributes through a separate path that never called the expansion. The
  browser fell back to a native full-page POST. `gosx check` gave the
  author no warning. Fixes #179.
- All three server render surfaces now call the same shared rule,
  `gosx.ManagedFormShorthandTruthy`:
  - `RenderHTML` (`node.go`), the Go Node API path, for a `gosx.Node` tree
    built directly in Go.
  - The route package's file-program renderer, for a `.gsx` page or
    component served through the file-based router.
  - The island package's resolved-tree renderer, for a `<form>` inside a
    server-rendered island's initial HTML.

  A bare attribute, `"true"`, and an empty string (`data-gosx-managed=""`)
  all expand the form; only `"false"` opts out. An author-written
  `data-gosx-form*` attribute next to the shorthand — including
  `data-gosx-form-mode` — keeps its authored value; the expansion fills in
  only the contract attributes the author did not already write.
- The navigation runtime now also accepts `data-gosx-managed` on a
  `<form>` element at the same delegation point it already used for
  `data-gosx-form`. This covers a form a page builds after the initial
  render — for example, inside an island's client-side re-render — which
  no server render surface ever sees. That form is still discovered and
  intercepted.

## v0.42.1 (2026-08-16)

### The render loop runs for time-driven materials

- **A material that declares a `time` uniform now counts as an animation
  source.** `sceneAnimationState` enumerated transitions, autoRotate, compute
  particles, water, model animations, and spin — but not the per-frame clock
  fed to authored materials. A scene whose motion lives entirely in the
  shader clock (a starfield whose layer spin was removed, with twinkle and
  depth-wrap driven by `user.time`) reported "static" after one frame and
  froze on screen. Detection is structural — a `customUniforms` map or a
  `shaderLayout` uniform field named `time` on the raw wire scene — and the
  loop reports the new reason `material-clock`. Reduced-motion still stops
  the loop, and genuinely static scenes still rest.

- **The visual harness's local Chrome launch carries the WebGPU-on-
  SwiftShader flags**, so `--require-backend webgpu` can pass on a headless
  box instead of silently exercising the WebGL fallback.

## v0.42.0 (2026-08-16)

Fail closed, everywhere. Every change in this release either catches a
failure that used to be silent or widens a strict surface without giving up
its guarantee. The batch began as an audit from one production app
(gridiron-2000); all eight filed issues land here.

### Strict components: concatenation, boolean If, and a fail-open fix

- **String concatenation in strict expressions.** A strict component may now
  write `class={"team-mark tone-" + props.Tone}`: chains of string literals
  and string-typed props fields, enforced at the validator, the lowerer, and
  the generated check program. Non-string operands and every other binary
  operator still fail closed with dedicated diagnostics.
- **`<If cond={props.Ready}>` in strict bodies**, plus the negated
  `== false` form, restricted to exact bool props fields. The transpiler
  emits `gosx.If`; no renderer change was needed.
- **Fixed: attribute-position prop reads were invisible to strict
  tracking.** Since v0.39, `collectStrictPropReads` never saw a `props.X`
  read inside an attribute expression, so a wrong-typed or omitted prop in
  `class={props.Tone}` passed every check. The tracking now covers
  attribute expressions; one fixture that accidentally relied on the gap
  was corrected. Re-audit of the motivating app: three of eight server
  components now qualify for the strict form.

### Declarative periodic revalidation

- **`data-gosx-revalidate-interval` / `data-gosx-revalidate-src`.** A page
  element may declare a poll interval (and optionally a same-origin source
  URL); the navigation runtime revalidates the page when the source body
  changes, skipping hidden tabs, focused form controls, and in-flight
  navigations. Live pages need zero app JavaScript. Cross-origin sources
  and sub-second intervals disable the feature with one console warning.

### Silent failures now speak

- **CLI/module version skew fails with the fix in the message.** A gosx CLI
  operating on a project pinned to a different m31labs.dev/gosx version
  stops before building: `gosx vX cannot operate on a project pinned to
  m31labs.dev/gosx vY. Run: go install m31labs.dev/gosx/cmd/gosx@vY`.
  Local replace directives skip the check.
- **Stale island programs are reported at startup.** `gosx build` stores a
  source hash per island in the manifest; the server compares at boot and
  logs `gosx islands: <Name> program in dist is stale ... run gosx build`.
  Old manifests without the field skip the check.
- **Unregistered file modules are reported at router build.** A routed
  directory with a page.server.go but no registered module logs
  `regenerate modules.go (gosx build)` instead of serving pages with empty
  data and 403 actions.
- **`.length` in legacy template conditions is rejected at check time.**
  `<If cond={data.picks.length == 0}>` rendered neither branch silently;
  `gosx check` now names the expression and suggests shipping a boolean.

### EnableNavigation reaches file-routed apps

- **`App.EnableNavigation()` now injects the navigation runtime for
  route.NewRouter apps.** The flag was a silent no-op for the file-routed
  path. Injection de-duplicates against a manually added script, so the
  documented workaround keeps working unchanged. The starter template's
  export test had encoded the missing injection as expected behavior; it
  now asserts the runtime is present.

### Behavior changes to note when upgrading

- **`.length` in a legacy template now fails at render time too, not only
  at check time.** File-routed templates compile at request time, so a
  deployed page that still carries `.length` in a condition returns an
  error page instead of silently rendering neither branch. Run
  `gosx check` before deploying this upgrade.
- **Strict components: three source patterns that v0.41.0 accepted now
  fail closed.** All three follow from fixing the attribute-read tracking
  hole: (1) a strict call site may no longer omit a prop that the
  component reads in attribute position — v0.41.0 rendered the file-route
  path with the value present and the generated-Go path with `class=""`,
  a real divergence; (2) a non-scalar props field read in attribute
  position is rejected; (3) local strict calls must pass every
  attribute-read field explicitly. Each failure names the prop and the
  fix in its diagnostic.

### Managed-form shorthand

- **`data-gosx-managed` on a form** expands at render time into the full
  five-attribute managed-form contract, with author-specified attributes
  winning over defaults. Templates no longer copy the attribute block onto
  every form, and a typo can no longer silently downgrade a form to
  full-reload behavior.

## v0.41.0 (2026-08-15)

Client resource cost. Every change in this release reduces what a GoSX page
asks of the visitor's browser: fewer bytes shipped, fewer bytes parsed, fewer
bytes retained.

### Shader deduplication now covers JSX-authored scenes

- **`marshalEngineProps` runs the shader-lib hoisting pass.** Scenes written as
  `.gsx` children never reach the typed SceneIR collections, so the existing
  hoisting pass could not see them and every repeated shader string shipped in
  full, once per element. The m31labs.dev home page carried one 1,385-byte
  fragment shader twelve times over. The pass now runs on the canonicalized
  engine props map; the browser side already inflated `*Ref` fields, so wire
  output shrinks with no runtime change. On that page the manifest lost 46 KB
  (7.2% of the HTML) and repeated shader text fell 87%.

### Split scene loading for GLB models

- **A GLB can name an immutable geometry base and ship only what rotates.** A
  scene whose point colors change on a schedule no longer re-downloads its
  unchanged geometry: the overlay GLB names its base in root extras
  (`gosx.baseSrc`), and the loader fetches the base (served content-addressed
  and immutable), patches point colors, positions, and sizes by layer id, and
  appends any layer that exists only in the overlay. A count mismatch refuses
  the patch and keeps the base attributes, so server-side skew degrades to
  stale colors instead of corrupt buffers.

- **`_POINT_SIZE` accepts quantized storage.** A builder may write point sizes
  as a normalized integer accessor with the dequantization factor in primitive
  extras (`gosx.pointSizeScale`); the loader multiplies it back. Halves the
  size stream against float32 at a worst-case error of scale/65535.

### Manifest parse memoized, DOM text releasable

- **`#gosx-manifest` is parsed once per element.** The WebGPU probe and the
  runtime tail each ran a full `JSON.parse` of the manifest during one boot —
  hundreds of kilobytes parsed twice. The parse is now memoized per element
  and published as `window.__gosx_manifest`; the scene3d water shader readers
  reuse it instead of re-parsing DOM text.

- **Opt-in `data-gosx-release` drops the manifest text after boot.** The JSON
  string is dead weight once the object graph exists. A server opts in per
  renderer with `ReleaseManifestText()`; the default remains retention because
  app scripts may read the element's text after boot. Late consumers must use
  `window.__gosx_manifest`.

## v0.40.1 (2026-08-14)

v0.40.0 was tagged and is present on the module proxy, but it is not usable:
its `go.mod` carried a local `replace` directive for `gotreesitter` pointing at
a scratch path, so the module does not resolve anywhere else. The release job
caught it and published nothing. v0.40.1 is the same work with that directive
removed. Do not depend on v0.40.0.


### Browser runtime sources move to TypeScript

- **39 of the 70 `bootstrap-src` sources are now TypeScript.** `buildbootstrap`
  classifies each source by its own extension and transpiles it with its own
  esbuild loader, so a `.ts` source must parse on its own. The 31 sources left
  as JavaScript are the concatenation fragments: the `26*-prefix` and
  `26*-suffix` wrapper pairs open a scope in one file and close it in another,
  which no single-file parse can accept. Converting those needs the wrapper
  architecture dissolved into modules, and is not attempted here.

- **The shipped bundles are unchanged in behaviour.** Total bundle growth is 8
  bytes across 1.69 MB, and every byte of it is esbuild choosing different
  short names for minified locals after the transpile step. The Scene3D
  decompress bundle is byte-identical. The full browser runtime suite passes,
  1078 of 1078.

- **`perf/ouroboros` reads TypeScript sources.** `collectFiles` walked
  `bootstrap-src` for `.js` only, so every migrated source silently dropped out
  of the global-symbol inventory and read as unexplained anchor drift. The walk
  now accepts both extensions and `parseBrowserSource` selects the grammar from
  the file extension.

- **Upgraded gotreesitter to v0.50.1 and selena to v0.5.2.** gotreesitter
  v0.50.x carries the fix for TypeScript and TSX splitting a signed right-shift
  operator into two generic closers, which blocked `11a-scene-decompress` from
  migrating at all. Taking it also required selena v0.5.2: gotreesitter v0.49.0
  added a leaf-tiling invariant that declines a subtree whose span contains
  bytes no child covers, and selena declared its `//` comment rule hidden, so
  comment bytes belonged to no node. Every `.sel` source containing a comment
  failed to parse on gotreesitter v0.49.0 and later until selena made the rule
  visible.

## v0.39.0 (2026-08-12)

### Typed GoSX grammar and fail-closed browser runtime contracts

- **Strict typed components, alongside the original style.** `.gsx` files can
  declare `component Name(props: GoType) { ... }`. The prop contract is an
  ordinary Go type and the declaration has an implicit `Node` result, while
  the body still uses an explicit `return`. Strict server components currently
  use one top-level GSX return and a deliberately small renderer-safe
  expression surface: quoted strings, `true`/`false`, ungrouped non-negative
  base-10 integers in the `int64` range, finite ungrouped decimal floats, or
  one direct, parity-safe built-in scalar field on `props`;
  unsupported Go control flow, locals, helpers, and cross-file component calls
  fail closed instead of type-checking one program and rendering another.
  `gosx check`, build, dev, export, and render ask the Go compiler to reject
  unknown fields and incompatible values. Existing
  `func Name(props GoType) Node` components remain supported, and both styles
  can coexist in a file; component calls stay within one declaration style in
  v0.39 so legacy dynamic calls cannot bypass the strict prop contract.
  Same-file strict calls accept exact Go field names or unambiguous TSX-like
  lower-camel aliases, and explicitly require every rendered prop even when
  its value is `0`, `false`, or `""`. Islands, engines, renderer builtins,
  element spreads, and nested Node composition retain the legacy declaration
  style in this release.
- **Ouroboros O0.2 evidence infrastructure.** Runtime inventory, browser,
  comparison, and pixel evidence now carries source identity, uses portable
  artifact references, and fails closed on missing or mismatched receipts.
  Monotonic ceilings and pixel tolerances are policy-owned rather than trusted
  from a self-reported result. A canonical hardware/browser baseline and the
  final CI evidence gate remain deliberately deferred; this release does not
  claim that either one is committed.
- **Typed browser runtime authorities.** Hand-written TypeScript sources own
  the browser build and host lifecycle, with generated bundles checked for
  source and diagnostic parity. Framework internals are grouped beneath
  `window.__gosx.host` and `window.__gosx.runtime` instead of adding new
  ambient `window.__gosx_*` names.
- **Versioned WASM boundary and capability-linked profiles.** The browser
  validates ABI version 2, mailbox version 1, manifest identity, feature mask,
  and runtime variant before hydration. Production manifests publish `core`,
  `engine`, `collab`, and `full` artifacts; `islands` remains a read-compatible
  alias for older manifests, not a fifth advertised profile.
- **Breaking relay hardening.** URL-driven preview relay no longer defaults to
  a wildcard origin. `?gosx-preview=1` must be paired with a canonical absolute
  HTTP(S) `gosx-preview-origin`. The programmatic Bridge API still accepts an
  explicitly requested `"*"` for local development and warns when it is used.
- **Scene3D browser migration and rendering additions.** Scene3D host authority
  moved into the TypeScript browser pipeline, with source-owned WebGPU/WebGL
  environment handling, water taps, embers, FXAA, and compatibility evidence.
- **Boolean-attribute and reconciliation hardening.** Browser patching keeps
  HTML presence semantics (including `hidden="until-found"` and value-bearing
  attributes), while TinyGo reconciliation retains its compiler-safe path.

## v0.38.1 (2026-08-10)

### Patch: TinyGo island-reconciler fix, attribute-value fix, gzip passthrough fix

- **TinyGo subtree-reuse miscompile.** `appendResolvedNode` assigned a
  resolved node's `Children` through a pre-fetched slice index while the
  right-hand call could grow and reallocate the same tree's backing array.
  Standard Go's copy-on-grow keeps the old and new arrays byte-identical at
  that index, so the stale write still landed correctly; TinyGo does not
  honour that, and the write landed in the abandoned array instead. The
  visible symptom: a multi-child island with a reactive `Each` or a
  signal-driven boolean/empty attribute dropped its first re-render, then
  appended a duplicate subtree on the next one. Binding the result to a
  local variable before the indexed assignment removes the stale address.
  `client/vm/island.go` additionally forces the spare-buffer recycle, the
  subtree-diff skip, and the subtree-reuse plan itself off under a TinyGo
  build tag, so production keeps the pre-optimisation evaluation path while
  native/standard-Go builds keep the fast path the fuzz targets cover.
- **Attribute-value fix.** `client/js/patch.js` renders an empty attribute
  value as `setAttribute(name, "")` and never writes the string
  `"undefined"` into a boolean attribute (`value`, `required`, `hidden`,
  and the rest of the presence-attribute set now go through one
  `BOOL_ATTRS` path instead of a narrower property-only list).
- **Gzip double-encode fix.** `server/gzip.go` now passes pre-encoded
  upstream responses straight through (`Content-Encoding` already set)
  instead of compressing them a second time under the gzip writer, for
  both direct writes and flushed streaming responses.

## v0.38.0 (2026-08-09)

### Island-VM core: capability-scoped browser handlers, computed signals, hub refresh

- **Browser host receiver.** A framework-owned, root-scoped capability
  surface (`browser` receiver) for island handler effects: microtask-isolated
  dialogs and focus movement, deferred activation, clipboard access, managed
  navigation and refresh, deferred form submission, event control, and
  scrolling. Handlers author against `browser.Activate(...)` and similar
  calls; the framework lowers each to a host call and resolves it through a
  registered `HostReceiverFactory` (`client/bridge.RegisterIslandHostFactory`)
  at hydration, keeping host objects out of serialized island programs.
- **Typed event payloads.** Compact, typed keyboard, pointer, drag/drop,
  dataset, and timing payloads reach handlers instead of raw DOM event
  objects, with lifecycle-safe document/window event conventions.
- **Manifest-selective delegated listeners.** Hydration manifests select
  which delegated listeners an island needs, with legacy-manifest
  compatibility, explicit zero-listener eventless manifests, and ownership
  boundaries that keep nested islands from claiming a parent's events.
- **Chained computed signals.** Island programs run reactive computed
  definitions (`signal.Derive`) that chain across DOM, Scene3D, and Canvas2D
  surfaces, with shared-signal rebinding, prop invalidation, and
  hot-reload/disposal cleanup. Dispatch is guarded against reentrancy; reload
  binds new shared and computed inputs before its single DOM reconcile.
- **Boolean HTML attributes.** A shared `internal/htmlattr` helper normalizes
  boolean attribute rendering and hydration (for example `disabled`,
  `checked`) so island VM state and server-rendered markup agree.
- **Navigation and hub refresh.** Forced soft-route refresh with mutation
  revalidation, debounced hub-triggered refresh bindings, and direct JSON
  storage-to-signal hydration.
- **Accessible managed forms.** Scoped managed-form result projection,
  including stale-error cleanup, status announcement on submit, and
  invalid-field focus.

## v0.37.1 (2026-08-09)

### Patch: grammar-blob authority and parser diagnostics

- **Grammar override integrity.** Compilation refuses an override grammar blob
  that is not byte-identical to GoSX's embedded grammar, closing the stale
  parse-table mismatch that caused issue #139.
- **Self-closing SVG parsing.** Regression coverage preserves nested and
  self-closing SVG markup through the corrected grammar path.
- **Parse diagnostics.** Invalid source now reports a useful parser failure
  even when the syntax tree contains no explicit error node.

## v0.37.0 (2026-08-09)

### New framework surfaces that retire app-authored scripts

Three features moved out of the first consumer (m31labs.dev) and into the
framework, so any GoSX app gets them declaratively:

- **Scene3D first-content reveal.** An opt-in
  `data-gosx-scene3d-reveal-class` mount attribute names a CSS class. After
  the first frame with drawable content, the mount stamps
  `data-gosx-scene3d-revealed="true"` and the runtime adds the class to the
  document element; dispose removes it. Apps fade a static boot placeholder
  with pure CSS instead of a hand-written readiness watcher.
- **Lantern Scene3D inspector.** A read-only dev inspector served embedded
  at `/gosx/devtools-lantern.js` (`server.DevtoolsLanternPath`). Shift+D
  toggles a panel with truthful render FPS, backend and adaptive-quality
  state, live node-type counts, draw calls, and camera state — all read
  from the debug registry the production bundle already ships.
- **YouTube audio bridge.** A declarative background-audio bridge served
  embedded at `/gosx/youtube-audio.js` (`server.YouTubeAudioBridgePath`).
  Elements with `data-gosx-youtube-audio="<url>"` toggle one shared hidden
  player; the active element carries
  `data-gosx-youtube-audio-state="playing"` for CSS styling.

Embedded runtime assets resolve before the runtime asset root, so they work
in bare `go run` development with no build step.

### Editor

- Fixed blank-area clicks in the native editor: clicking below the last
  line focuses the end of the document. It no longer appends newlines or
  dispatches a synthetic input event, which corrupted autosave state in
  consumer apps. The source textarea also gained a configurable accessible
  name (`Options.Label`, falling back to `Title`, then "Editor").

### Since v0.36.0, grouped

This release also rolls up the main-line work merged since v0.36.0:

- **Scene3D rendering** — retained geometry, HDR IBL, native lighting and
  post FX additions, DOM region bindings for custom post effects,
  HTML-texture surfaces gated on confirmed uploads, hardened WebGL
  instanced draws with point budget scaling, WebGPU bind-group and
  pipeline-key memoization, and per-feature chunk splitting with
  re-measured size ceilings.
- **Runtime and navigation** — late engine factory registration, stable
  engine IDs with a page cache TTL, soft-navigation replay of opted-in
  inline scripts, declarative submit-action preservation, and Scene3D
  scroll and device lifecycle stabilization.
- **Water** — quality profiles and workload telemetry.
- **Server** — trailing-slash redirects no longer capture descendant
  paths.
- **Parser** — nested GoSX parsing fixed on forward GoTreeSitter (v0.47
  line), which lets consumers drop their gotreesitter downgrade pins.
- **CI** — Go CI split into parallel unit and CLI lanes with a focused PR
  race lane.
- **Showcase** — the Blackglass Beacon demo became the Coast world with
  headless render evidence.

## v0.36.0 (2026-07-26)

### Checkable cross-file claims (`internal/claimcheck`)

A comment that describes code in another file goes stale in silence. One audit
found eight such comments in two days. The worst of them said a feature did not
work when it did, which tells the next author to delete working code.

- Added `internal/claimcheck`. Write one marker line inside an ordinary comment.
  The marker names a verb, a repository-relative path, and a regular expression
  in backticks. The verbs are `has`, `lacks` and `count=N`.
  `TestRepoClaimsHold` walks the tree, parses every marker, and checks it
  against the file it names.
- A missing target file fails. It never skips. A marker that does not parse
  fails with a different message than a claim that is false, so a typo can never
  read as a passing guard.
- The walk asserts a floor on the claim count and asserts that every parsed
  claim was evaluated, so a checker that reads nothing cannot report success.
- The mechanism is about 300 lines and works across build tags and languages,
  because it reads source as text.
- Converted 38 comments, including the Go and JavaScript canvas board event
  enums, the engine-surface and canvas2d browser seams, the island tree
  lifetime rule, the audio engine homes, and the asset pipeline codec scope.

### Corrected asset pipeline codec scope

The `assetpipe` package doc said Execute materialized three actions and that
`texture-transcode-ktx2` still needed a block encoder. Execute materializes six,
and the BC1, BC3, BC4, BC5 and BC7 encoders shipped. The paragraph told a reader
to write an encoder that already existed. ASTC, ETC2 and BC6H remain refused,
and `RefusedTextureFormats` names each with the reason.

### Corrected island renderer hot-path note

`island.NewRenderer` said `route/fileeval.go` reached it once per request. That
file names neither the package nor the function. The per-request caller is
`server.NewPageRuntime`, which `server/page_state.go` runs for every page
response.

### Removed dead WASM data externalization

`cmd/gosx/wasmstrip.go` held `wasmExternalizeData`, `readLEB128` and
`readSignedLEB128`: about 140 lines with no caller anywhere in the tree, no
test, and no browser loader for the `.data` sidecar it wrote. The v0.13.0 entry
advertised it as shipped. The file is deleted and that entry is marked
withdrawn.

### Procedural point clouds (`scene.PointsGenerator`)

`scene.Points` accepted only explicit `Positions` and `Sizes` arrays. A
deterministic point cloud therefore paid full serialization cost for data the
client can derive. The m31labs.dev star field shipped an 852,163-byte inline
JSON manifest — 16,200 positions and 5,400 sizes — on every content route, for
values that are pure arithmetic on a seed.

- Added `scene.PointsGenerator`, an optional descriptor on `scene.Points` that
  replaces the arrays with a recipe: kind, seed, stride, per-lane offsets, box
  centre and extent, and the size curve. The client expands it at mount into
  the identical arrays. A layer with no generator serializes exactly as before.
- Explicit `Positions` always win. When both are set the arrays are kept and
  the descriptor is dropped, so the payload never carries redundant data.
- `PointsGenerator.Generate` expands the same values server-side for tests,
  asset baking, and any Go consumer that needs the geometry.
- The wire form is `PointsGeneratorIR` (`generator` on the points record).
  A 5,400-point layer serializes to 218 bytes.

Go and JavaScript must agree exactly, and platform transcendentals do not.
Measured over seeds 0..20000 of the `fract(sin(s*12.9898+78.233)*43758.5453)`
hash, Go's `math.Sin` and V8's `Math.sin` produce different bits for 19.78% of
seeds, peaking at 7.276e-12. The divergence is small but unbounded in
principle: an argument landing within one quantum of an integer makes the two
sides disagree about `floor()`, which moves a point across its whole axis.

- `scene/points_generator.go` defines the shared spec: `canonicalSin`,
  `canonicalLog` and `canonicalExp` are ports of Go's own pure-Go kernels,
  with every product wrapped in an explicit `float64()` conversion to block
  fused multiply-add on arm64 and ppc64. `canonicalPow` is `exp(y*log(x))`.
- `client/js/bootstrap-src/11b-scene-points-generate.js` is the matching
  JavaScript. Both sides use only `+`, `-`, `*`, `/` and comparisons.
- `canonicalSin` reproduces Go's `math.Sin` bit-for-bit over the generator
  argument range, so adopting the kernel moves no existing point.
  `canonicalPow` tracks `math.Pow` to within 1.11e-16.
- `scene/testdata/points_generator_golden.json` pins four descriptors by
  SHA-256 over the little-endian IEEE-754 bytes of their expanded arrays.
  `scene/points_generator_test.go` and
  `client/js/11b-scene-points-generate.test.mjs` assert against the same
  fixture, so a divergence fails on whichever side drifted.
- Strict IR validation accepts a `generator` in place of positions and rejects
  an unknown kind. At runtime an unrecognized recipe zeroes the layer count so
  the layer disappears instead of indexing an empty buffer.

### Post-FX recovery and device-loss latch fixes

A WebGPU device-loss event pushed a scene down a two-step ladder: demote
post-processing, then fall back to WebGL. Once demoted, a scene stayed
demoted for the rest of the session even after the GPU recovered, and two
independent watchers counted the same loss event twice.

- The ladder is now three steps: demote, restore, fallback. A scene climbs
  back onto full post-processing after running clean for a scaling number of
  consecutive frames, instead of staying demoted forever.
- Automatic restore is capped at three attempts, with each attempt requiring
  a longer clean streak than the last. A scene that keeps failing latches
  post-FX off permanently instead of oscillating between demote and restore.
- `device.lost` was counted once by 16a's renderer-local handler and once
  more by 16z's shared watcher, for a single physical loss. The count is now
  taken once.
- `lastDeviceLostInfo` is now kept per renderer instead of on the shared
  probe snapshot, which a successful re-probe clears before the watchdog can
  read it. The watchdog reads a value the probe no longer owns.
- A scene that falls back from WebGPU to WebGL after a device loss can now
  climb back onto WebGPU once the probe re-acquires a working device, instead
  of running WebGL for the rest of the session.
- Device-lost reason and message (`destroy`, `driver-reset`, `OOM`,
  `internal-error`) are now on the DOM and in render-watchdog-recovery
  telemetry, so production can distinguish them instead of seeing one opaque
  loss event.

### Motion reveal guard scoped to a single page life

`data-gosx-motion-revealed` was a plain `"true"` flag that dispose never
clears, because its purpose is surviving dispose and remount. A boolean
cannot tell "re-observed in this page life" from "carried over from a
different page life through server-rendered markup or a stale DOM value".
The stale value suppressed the reveal permanently: hero text mounted in its
markup-declared hidden state and never animated in.

- The boolean is now a per-evaluation token generated once at module load
  through Web Crypto, with a `Math.random`/`Date.now` fallback. The guard
  matches only when the write and the read happened in the same bundle
  evaluation.
- A bfcache resume does not re-evaluate script, so the token stays paired
  with the suspended realm and the guard still holds across that path.
- Regression tests cover a stale literal `"true"`, a stale token from a
  different evaluation, and a same-life token that must still skip the
  replay.

### Render-truth telemetry

Every existing counter answered "what was asked for", not "what reached the
framebuffer". That gap let a `customPost` effect draw zero pixels for three
sessions, and three mesh planes draw nothing for two weeks, with no signal
that anything was wrong.

- Added a shared render-truth module
  (`client/js/bootstrap-src/15a-scene-postfx-shared.js`) that reports
  observed GPU actions: per-effect post-chain state (missing, pending,
  failed, ok) and dispatch count; submitted-versus-drawn-versus-culled mesh
  and point counters; uniform-time advancement; Dawn/Tint versus wgpu/naga
  implementation identity; an ordered event journal for fallbacks and device
  loss; latched host-page decisions; and captured `getCompilationInfo`
  output on authored shaders.
- Both renderers feed the shared module. WebGL counts each `gl.drawArrays`
  call and marks post-chain effects per frame. WebGPU marks at the
  `fullscreenPass` dispatch funnel, so bloom's four internal passes count
  honestly and a missed case cannot happen. Both publish the same
  backend-neutral attributes, so a probe never has to branch on which
  renderer won.
- Added a consolidated `data-gosx-scene3d-render-backend-truth` JSON record
  at the mount, unifying fallback reason, implementation identity, adapter
  info, device-loss state, events, shader diagnostics, post-chain state, and
  uniform time in one read.
- Added `data-gosx-scene3d-render-gpu`, derived from the backend that
  actually ran, so a Canvas2D mount can never report `gpu=true`.
- Gated on the diagnostics tier
  (`__gosx_scene3d_render_truth` / `__gosx_scene3d_webgpu_telemetry` /
  `scene3dDiagnostics`), so production pays only one boolean read per frame.
  When the tier is off, renderers build no chain records, format no
  strings, and touch no DOM.
- Test coverage asserts that the authored-versus-drawn distinction survives,
  that a hostile effect name cannot forge a chain entry, that uniform-time
  advancement flips once the clock moves, and that implementation identity
  separates Dawn/Tint from wgpu/naga by user agent.

### Hub authorizer test flake

`TestHubBinaryChangeAuthorizerRejectsActorSubstitutionBeforeMerge` failed
intermittently. The bootstrap Bloom filter that seeds `clientState.PeerBloom`
has a measured false-positive rate near 10%. A false positive on the test's
single change made `GenerateSyncMessage` advertise only the new head and
omit the change bytes the test needed to inspect.

- The test now clears `clientState.PeerBloom` before generating the sync
  message, so the change is always present in the frame.
- The Bloom-driven omit-and-retry path stays covered elsewhere, in
  `TestHubSyncDocBootstrapsAndAppliesBinaryChanges`, which forces the false
  positive on purpose. This test now isolates only the authorizer's
  per-change actor-binding decision.

### Navigation bootstrap detection

A soft navigation could report a false `engine-remounted` telemetry event on
the very first page load. `bootstrapPage()` read `isNavigationBootstrap`
after `pendingEngineReuseIDs` had already coerced its argument to a `Set`, so
the downstream check `reuseEngineIDs instanceof Set` was always true and
could not distinguish a first load from a real remount.

- `isNavigationBootstrap` is now captured at `bootstrapPage()` entry, before
  the coercion, and threaded through `runtimeReady()` into
  `mountAllEngines()`.
- Added a regression test asserting that a genuine first page load never
  emits an `engine-remounted` event.

## v0.35.10 (2026-07-26)

WebGL custom post-process passes received no reserved auto-uniforms. The pass
read `time` as 0 on every frame, so each time-driven effect stayed inert. A
Selena post pass that fades in, flows, or animates showed a static first frame.

- `applyCustomPost` in `client/js/bootstrap-src/16-scene-webgl.js` read only the
  author-supplied `effect.uniforms` map. Reserved auto-uniforms are not in that
  map. The pass therefore received 0 for `time`, `mvp`, `modelMatrix`,
  `normalMatrix`, and the context-class names `cameraPos`, `sunDir`, `sunColor`,
  and `ambient`.
- v0.35.9 made this defect reachable. Before v0.35.9 the post effect kind was
  folded to lower case, so `customPost` matched no backend case and the pass
  never ran. The uniform defect was present but unreachable.
- The WebGL mesh path and the WebGPU post path always resolved these names. The
  mesh path calls `selenaUniformValue` through `uploadSelenaUniforms`. The
  WebGPU post path calls `sceneSelenaUniformValue` through
  `sceneSelenaUniformData`. Only the WebGL post path skipped the resolver.
- `createScenePostProcessor` now accepts the renderer's Selena uniform resolver
  as a parameter, and the render loop supplies `selenaUniformValue`. This
  matches the WebGPU side, where `wgpuCreatePostProcessor` already accepts
  `sceneSelenaUniformData`.
- `applyCustomPost` now resolves every declared uniform block field through that
  resolver. Precedence is unchanged: reserved names resolve first, then the
  author map, then the compiled layout defaults, then a typed zero. A declared
  `param time` ships a compiled default of 0 inside `customUniforms`. Reserved
  names resolve first so that default cannot shadow the clock.
- Compiled layout defaults now apply to custom post fields that the author does
  not set. The old code skipped such a field, and GLSL then read 0.
- Uniform upload is now driven by the declared field type through a shared
  `sceneSelenaUploadUniform` helper. The old post-path code chose the upload
  call from the JavaScript shape of the value, so a `vec3` field that held a
  bare number went out as a scalar. The mesh path and the post path now share
  one upload function and cannot diverge again.
- Added a regression test that asserts uniform CONTENT, not dispatch. It mounts
  a WebGL scene with a `customPost` effect, advances the clock, and requires a
  nonzero `time` that tracks `performance.now()`. Earlier tests asserted only
  that the pass dispatched, which is how this defect stayed hidden.

## v0.35.9 (2026-07-26)

Scene3D custom post-process passes now execute. `customPost`, `toneMapping`,
and `colorGrade` never ran on either backend, so any app that authored one
received nothing at all.

- `normalizeScenePostEffect` forced the effect kind to lower case. That rewrote
  `customPost` to `custompost`, `toneMapping` to `tonemapping`, and `colorGrade`
  to `colorgrade`. Both backends dispatch with `switch (effect.kind)` and `===`
  against camelCase constants, so all three kinds fell through to
  `default: break;`. The effect stayed in scene state, the post chain still ran,
  and the mount attributes still counted the effect. Zero pixels were written.
  Only the all-lowercase kinds survived: `bloom`, `ssao`, `dof`, `fxaa`, and
  `vignette`.
- The normalizer now folds case for matching only, then returns the exact
  spelling both backends dispatch on. An unknown kind keeps the author's
  spelling, so a newer backend still receives it.
- The planner emits `colorGrade` for `color-grade`, `color-grading`, and
  `colorgrade`. The CSS `--scene-filter` path writes straight into scene state
  and skips the normalizer, so the hyphenated spelling left that pass unmatched
  as well.
- WebGL now assigns the return value of `applyCustomPost` unconditionally. The
  helper returns `null` to report that the pass already drew to the default
  framebuffer. The old `if (next !== null)` guard dropped that signal, so the
  closing `blitToScreen` painted the unprocessed scene over the pass output. A
  trailing custom pass wrote no visible pixels even when it compiled and drew
  correctly.
- WebGPU passes `packSelenaUniforms` into `wgpuCreatePostProcessor` as a
  callback. The uniform packer lives in a sibling closure, not an enclosing one,
  so the previous bare call raised a `ReferenceError`. The customPost case was
  unreachable, which hid the defect.
- New regression tests drive the real author path on both backends: props to
  `createSceneState` to bundle to `renderer.render`. They assert that the pass
  reaches shader creation and that it is drawn with its own pipeline.
  `scripts/forced-red-custompost.go` reads back canvas pixels under SwiftShader
  and confirms that a forced-red custom pass is the only draw that reaches the
  canvas.

Scene3D debug tooling:

- `gosx visual --require-backend` accepts `webgpu`, `webgl`, or `any-gpu`. It
  reads the `data-gosx-scene3d-backend` attributes after the settle wait and
  fails the capture before any pixel comparison when a mount missed the
  requirement. The error names each failing mount, separates a Canvas2D
  fallback from a wrong GPU family, and prints the headless Chrome flags that a
  software GPU needs.
- `window.__gosx_scene3d_require_gpu` lets a custom capture harness refuse the
  Canvas2D fallback without disabling the WebGL path, because WebGL is also a
  real GPU backend.
- A new `/docs/debugging-scene3d` page describes the four tiers of Scene3D debug
  tooling: the CPU reference renderer, the state and draw recorder, the live
  inspector, and the compositor diagnostics.

Upgrade note: an app that authors `customPost`, `toneMapping`, or `colorGrade`
receives those passes for the first time on this release. Review the visual
result before you ship.

## v0.35.8 (2026-07-26)

WebGPU mesh rendering now preserves authored two-sided materials and reports
enough telemetry to distinguish submitted work from CPU view culling.

- Double-sided mesh objects select a no-cull WebGPU pipeline. The behavior
  applies to standard materials, custom Selena materials, and skinned Selena
  meshes; other objects retain back-face culling.
- Scene3D WebGPU telemetry separates bundled mesh objects, submitted mesh draw
  calls, and objects rejected by CPU frustum culling. Diagnostics can now tell
  whether missing geometry was culled before submission instead of treating
  every bundled object as a draw call.
- Selena pipeline caches include the cull mode, preventing one mesh's
  double-sided setting from leaking into another mesh that shares a material.
- CI installs Go in the JavaScript job and excludes the browser-only
  `chromedp` integration test from ordinary unit runs, making the required
  checks reproducible on clean runners.

An audit of every package produced measured evidence for a set of long-standing
defects. This entry records the fixes. Several change public defaults, and the
security items change them deliberately: each one now fails closed.

### Breaking — security

Read this section before upgrading. Four of these defects were exploitable.

- **Session cookies now expire on the server.** The signed and encrypted
  envelope carries an issue timestamp, and `decodeCookie` rejects an envelope
  older than `Options.MaxAge`. Before this change nothing checked age, so
  `MaxAge` only set browser attributes and a captured cookie replayed forever.
  A session past half its lifetime is renewed. A timestamp more than five
  minutes in the future is rejected.
- **Timestamp-free cookies expire after a grace window.** A cookie written by
  an older release is accepted inside `Options.LegacyCookieGrace` (30 days by
  default) and immediately re-issued with a timestamp. The window starts at
  manager creation, so a process restart restarts it. **Set
  `LegacyCookieGrace: -1` once your rollout completes**, or a captured
  pre-upgrade cookie keeps replaying.
- **Session cookies default to `Secure`.** Plain-HTTP development needs
  `Options.AllowInsecure: true`. Both `gosx init` templates now set it from
  `PUBLIC_URL`.
- **`auth.MagicLinkOptions` requires `BaseURL` or `AllowedHosts`.** The link
  origin was derived from `X-Forwarded-Host` with no allowlist, so an attacker
  could have a victim's magic-link token emailed to a host they control.
  `Issue` and `Send` now return `ErrMagicLinkBaseURLRequired`, and
  `RequestHandler` answers 500 for the configuration fault.
- **`auth.WebAuthnOptions.Origin` is mandatory.** `effectiveOrigin` fell back
  to request headers, which defeats the primary anti-phishing check. Every
  ceremony now returns `ErrWebAuthnOriginRequired` without it, and the relying
  party ID derives from the configured origin rather than `r.Host`.
- **`X-Forwarded-Proto` and `X-Forwarded-Host` are ignored** unless
  `auth.ForwardedTrust` names the proxy addresses and the request arrives from
  one of them.
- **Redirect targets reject a backslash, a control character, and `%5c`.**
  `/\evil.example` passed every previous check, and browsers normalize `\` to
  `/`, so it resolved to a protocol-relative jump. The same helper guards
  OAuth and WebAuthn. A cross-site `Referer` no longer steers a redirect-back.
- **An oversized session writes no cookie** and reports through
  `Options.OnError` and `Store.Err()` instead of failing silently.
  `session.New` rejects a `__Host-` name that is not `Secure`, sets a domain,
  or uses a path other than `/`.

### Breaking — caching

- **Automatic ETags are derived from the response body.** They previously
  hashed only the request, the cache keys, and the revalidation versions, and
  `ApplyCacheHeaders` ran before the body existed — so any data-dependent page
  using `ctx.CachePublic` served **stale content behind a 304** until an
  explicit revalidation. A body-derived validator is strong; the bodyless form
  stays weak. New API: `ApplyCacheHeadersForBody`,
  `CacheState.SetRepresentation`, `HasRepresentation`, `ContentAddressed`.
- **`no-store` and `no-cache` responses carry no automatic ETag**, so a wrong
  304 is now impossible on them.
- A 304 costs one render, because an honest content-derived validator needs the
  body. Rendering is now roughly ten times cheaper, so this is a smaller cost
  than it was. The per-request ID and CSP nonce are excluded from the digest,
  since neither describes the resource.

### Fixed — physics

- **All eight declared collider shapes now collide.** Cylinder, cone, convex
  hull and triangle mesh were selectable through the public API and the scene
  bridge, but the narrowphase had no case for any of them, so they silently
  passed through everything. They also reported an infinite bounding box, which
  made the broadphase pair them against every other collider. Convex pairs now
  resolve through GJK with EPA; meshes use a bounding-volume hierarchy with
  per-triangle tests. Mesh against mesh remains unimplemented and reports
  `ErrMeshPairUnsupported` at construction rather than failing quietly.
- **A collider the engine cannot use fails loudly.** An unusable radius, a
  coplanar hull, bad indices, or an unknown shape name now sets `Collider.Err()`
  and produces a finite zero-extent bounding box. A convex hull or mesh authored
  through the scene IR is rejected at bridge time, because `scene.Collider3D`
  carries no vertex buffer and such a collider would have no geometry.
- **Continuous collision detection no longer scans every collider.** The sweep
  iterated the whole collider list for each collider of each dynamic body and
  filtered to static targets inside the loop. The broadphase now keeps a static
  sub-index that the swept query consults. Measured at 3,200 bodies, the
  continuous path costs about 1.3 times a discrete step instead of 4.9, and per
  step allocations fell from 16,725 to 3,210. Broadphase candidate generation is
  now allocation free.
- **Expanding polytope search could report a penetration depth of exactly
  zero** for a deeply overlapping hull or cylinder pair, which the solver
  accepts and then corrects by nothing.

Two pre-existing behaviours are unchanged and documented rather than fixed: a
dynamic body resting on a static box freezes laterally, because continuous
detection is currently what holds spheres up on planes; and mesh collision has
no internal-edge filter, so a body crossing a triangle boundary can receive an
edge normal instead of a face normal.

### Fixed — crashes

- **Two unrecoverable client crashes.** `SliceVal` and `SubstringVal` clamped
  the end index only from above, so `items[0:len(items)-1]` on an empty slice
  panicked. A cyclic value built by `arr[0] = arr` then overflowed the stack
  in `String`, `Eq` and the JSON path. Production builds pass `-panic=trap`
  and the client holds no `recover`, so either one killed every island,
  engine and hub on the page for the rest of the session. Both now degrade
  with a diagnostic. A fuzz target covers the expression VM.
- **Nested VM loops share one step budget.** The cap was per loop, so two
  levels permitted about 10¹² body evaluations. `SetForCap` had no callers.
- **The frustum near plane used the wrong clip-depth form** in the desktop
  renderer, which placed it at the midpoint of an orthographic range and
  discarded half the volume. Per-cascade shadow-caster culling rejected every
  caster.
- **Instance culling ignored per-instance scale**, so a scaled-up instance
  could vanish while on screen.
- **`BufferGeometry` raycast bounds understated the geometry**, so the
  broadphase dropped real hits on any mesh larger than a unit cube.
  `Lines` reported hits inside the empty middle of a wire frame. `Decal` was
  not raycastable at all.
- **`signal.Computed` deadlocked** when a subscriber read the computed value,
  because `Get` held its mutex across the notification. It now releases the
  lock before notifying, and propagates once instead of twice.
- **Dependency tracking is scoped to the calling goroutine.** It was
  process-global, so a read on one goroutine could land in a tracking window
  another goroutine had opened, and the computed subscribed to a signal it
  never read. An ordinary `Get` pays one atomic load for this.
- **Identical `Set` calls no longer notify.** A signal over a comparable type
  installs a default equality test, which also makes `Set` and `Get` faster
  than before.
- **`Batch` belongs to the calling goroutine, and says so.** Exact
  goroutine-scoped batching was implemented and then withdrawn: it made island
  dispatch — which batches signal writes on every user event — roughly four
  times slower, because `runtime.Stack` is Go's only portable identity source
  and costs microseconds. `Batch` keeps a documented single-goroutine contract
  plus a detector that panics when two goroutines write signals inside one
  batch, at no cost on the notification path. The detector is best effort in
  the same sense as the runtime's concurrent map write check: a foreign write
  that overlaps no other write goes undetected. A panic inside `fn` no longer
  leaves the package batching forever.
- `cmd/gosx` builds for `GOOS=js` again; its build constraint wrongly
  included WebAssembly.

### Performance

Measured before and after, on the same machine, with allocation counts stable
across runs.

- **`.gsx` server rendering.** A 100-item page costs 244 allocations instead
  of 9,435, and a depth-100 tree 40 instead of 862. Expressions lower once and
  cache; the compile cache keys on file modification time rather than a content
  hash of every request; the render environment is copy-on-write; and one
  `strings.Builder` threads the whole walk. The build manifest is no longer
  re-read per request.
- **CRDT text editing is flat rather than quadratic.** An insert costs about
  1.6 microseconds at any document size, against 5 milliseconds per character
  at 3,200 characters before. `Save()` produces about 5 bytes per character
  rather than 226.
- **Raycasting** gained a bounding-volume hierarchy: a 1,000-node graph
  answers in 1.3 microseconds instead of 133, and a 10,000-instance mesh in
  0.6 instead of 1,368. Exact intersection now covers torus, pyramid, torus
  knot, and arbitrary triangle meshes.
- **Desktop renderer frames allocate nothing** in steady state at any instance
  count. Pick targets, instance transforms, uniform packing and pass
  descriptors are all reused, and transform uploads are skipped when a
  fingerprint matches.
- **`game.World`** stores components in dense typed columns instead of nested
  maps, so a 10,000-entity query is allocation free and about twenty times
  faster. `GetComponent` is slightly slower, because lookup is now a binary
  search over ordered storage.
- **`semantic`** bounds its candidate set instead of requesting the whole
  store and re-ranking all of it. Dropping the exact re-rank entirely was
  measured and rejected: it costs top-one accuracy.
- **Scene3D serialization** no longer builds an intermediate map tree, which
  removes seven eighths of its allocations. The wire format is unchanged.

### Changed — Scene3D

- **The WebGPU backend honours all seven light types.** Spot, hemisphere,
  rect-area and light-probe previously rendered as point lights. The eight-light
  cap is gone; the buffer grows to 256 and reports beyond that rather than
  dropping lights. Rect-area diffuse response is exact; its specular response
  substitutes a representative-point lobe, and a light probe folds to ambient.
  Both shortfalls report through the capability verdict. Spot lights still cast
  no shadow.
- **GPU picking works on WebGPU.** The capability matrix had marked it
  unsupported there and required, so a single pickable object excluded WebGPU
  from a scene. Both matrix cells were wrong.
- **The WebGL renderer loads on demand.** A WebGPU-capable browser no longer
  downloads it, which removes about 34,000 brotli bytes from a Scene3D page.
  The fallback ladder still runs WebGPU, then device loss, then WebGL, then
  canvas.
- **The browser text-layout engine loads on demand**, removing about 9,000
  brotli bytes from every page that does not lay out text.
- **The glTF loader reads nine `KHR_materials_*` extensions** plus
  `KHR_texture_transform`. An asset using Draco, meshopt or Basis
  supercompression now raises a named error instead of building a corrupt
  mesh from compressed bytes.
- `scene.Compression` documents its real codec. It is per-chunk scalar
  quantization, not TurboQuant, and it has no delta stage.

### Removed

- `scene/cert` and the `gosx scene certify` command. Its statuses were literal
  constants, so it presented an author's self-assessment as measured evidence.
  `scene/harness` produces the real thing.
- `render/html.go`. It was a second IR-to-HTML renderer reachable only from the
  CLI. The request path uses one renderer now. `gosx render` output is compact
  and expands builtins as a result.
- `SceneIR.RenderGraph` and its types, which nothing populated.
- Fighting-game debug tooling from the Scene3D chunk, which every 3D page
  downloaded.

### Verification

- `make test-js` now runs the JavaScript test suite. It previously ran only a
  bundle-staleness check under a label claiming otherwise, so 610 tests and 12
  size budgets never executed in CI.
- The capability matrix has tests that corroborate each cell against renderer
  source. The existing drift guard only proved that two hand-written manifests
  agreed with each other, which is how two wrong `gpu-picking` cells stayed
  green.

## v0.35.7 (2026-07-25)

Declarative motion can now split text and stagger the reveal across the pieces.

`data-gosx-motion` already carried presets, triggers, easing, and reduced-motion
handling, but it animated an element as one box. Per-character and per-word
reveals therefore stayed in hand-written app scripts: measure the text, wrap
each unit in a span, assign an incrementing delay, drive the transition. That
script is the same in every app that wants the effect.

- Adds `data-gosx-motion-split="char|word|line"`, which wraps an element's text
  in `.gosx-motion-unit` spans once and animates each with the configured
  preset.
- Adds `data-gosx-motion-stagger="<ms>"`, offsetting unit N by `stagger * N`.
  `data-gosx-motion-delay` still sets the base offset.
- Whitespace stays as plain text nodes, so line breaking and word spacing do
  not change. Splitting is idempotent, so soft navigation replaying a page
  script cannot nest spans.
- `data-gosx-motion-state` settles to `finished` when the LAST unit ends, so it
  still summarizes the whole run.

Units animate through the Web Animations API with `fill: "both"`, the same as
unsplit motion. A reveal that never fires therefore leaves text VISIBLE. Scripts
that pre-hide with a CSS class and rely on a later class flip fail the other
way: when the flip is missed, the text is gone for the rest of the session.

## v0.35.6 (2026-07-25)

Fixes a regression in v0.35.5. Upgrade from v0.35.5 immediately if any page
injects a script body through an expression hole.

v0.35.5 made `<script>` and `<style>` bodies raw text. That also swallowed
`<script>{ClientScript()}</script>`, the established way to inject a
server-built script: the Go call was emitted as literal JavaScript, so the
browser raised a ReferenceError for the function name. Go builds and unit
tests did not catch it, because the damage only appears when a browser runs
the page.

- The external scanner now declines raw text when a body's first non-space
  character is `{`, so the expression hole lowers as it did before v0.35.5.
- `jsx_raw_text_element` accepts a raw body, an expression-hole body, or no
  body. The transpiler and IR lower each form correctly.
- Adds regression coverage for both shapes together, so neither can silently
  take the other's place again.

Known limitation: an inline script body cannot OPEN with a bare JavaScript
block, because `{` at that position marks an expression hole. Put a statement
before the block, or move the script to a `.js` asset.

## v0.35.5 (2026-07-25)

GSX now treats `<script>` and `<style>` bodies as raw text, the same way HTML
does. Before this release the parser read `<` and `{` inside an inline script
as GSX syntax, so `if (a < b) { run(); }` was silently corrupted or dropped
while the transpile call still reported success. Inline scripts had to be moved
into standalone `.js` assets to survive.

- Adds `jsx_raw_text_element` plus a `jsx_raw_text` external scanner token that
  captures a `<script>`/`<style>` body verbatim through its closing tag.
- Emits raw-text bodies as `gosx.RawHTML`, so operators such as `&&` are no
  longer HTML-escaped.
- Rejects transpiler output that does not parse as Go. A malformed construct
  used to emit wreckage and drop later declarations without an error.
- Reports unhandled `jsx_*` child nodes instead of dropping them, so a grammar
  addition can no longer go missing from the output.
- Removes `internal/transpile`, a byte-identical copy of `transpile` that
  `cmd/gosx` built against. A fix applied to one copy did nothing for the CLI.
- Adds `cmd/gosx-grammar-blob` to regenerate the embedded grammar blob, which
  `Language()` loads in preference to the in-code grammar.

## v0.35.4 (2026-07-23)

Scene3D camera depth, culling, and orbit controls now use the same forward-Z
convention across WebGL, WebGPU, and runtime control state.

- Fixes camera-space depth parity so WebGL and WebGPU cull against the same
  near/far rules and keep visible nodes consistent.
- Tightens depth assertion coverage for the transformed draw plan and both
  renderer paths.
- Aligns orbit camera state with the corrected Z convention so signal-backed
  and pointer-driven orbit controls report matching camera positions.

## v0.35.3 (2026-07-22)

GoSX now waits until after the first paint before it starts the initial
Scene3D render. This reduces LCP pressure on Scene3D pages.

- Replaces the Scene3D initial-render microtask with a cancellable double frame
  boundary.
- Keeps no-rAF and test environments asynchronous through framework frame
  scheduling.
- Adds runtime coverage for the frame boundary and disposal before frame two.

## v0.35.2 (2026-07-21)

Release hygiene update for the split Scene3D runtime work.

- Ships the lazy Scene3D command chunk and related build, dev, export,
  manifest, server, and island plumbing.
- Normalizes Scene3D shader library loading and preserves eligible engine
  canvases across split-runtime navigation.
- Adds compatibility aliases, mount readiness retry behavior, tests, generated
  runtime assets, and size budget updates for the new split chunks.

## v0.35.1 (2026-07-21)

Corrective release for the failed v0.35.0 publication. This release supersedes
v0.35.0 and sets the canonical release truth to v0.35.1.

- Ships Scene3D runtime reuse across eligible soft navigations.
- Publishes the Scene3D reuse public APIs and reuse telemetry.
- Fixes Scene3D shader and renderer metadata paths that produced noisy
  browser diagnostics.

## v0.34.0 (2026-07-20)

- Added persistent scene engines across soft navigations: `data-gosx-link`
  navigation (server/navigation_runtime.js) used to dispose EVERY mounted
  engine on every navigate() and let bootstrapPage() re-mount from the
  incoming manifest, so a page-spanning background (e.g. a Scene3D
  starfield) tore down and rebuilt its WebGL/WebGPU context on every nav —
  a visible re-mount blink even when the scene never actually changed.
  `window.__gosx_reusable_engines` (client/js/bootstrap-src/30-tail.js) now
  identifies engines safe to carry across a navigation instead: for the
  SAME engine id, the outgoing and incoming manifest entries must have the
  identical component, the identical mountId, and byte-identical serialized
  `props` (the structural scene payload). When they match, `disposePage`
  skips disposing the engine, `navigation_runtime.js`'s `replaceBody` moves
  the LIVE mount element (and Scene3D's canvas inside it) into the new body
  instead of cloning a fresh one — a same-document move preserves the
  rendering context; removal+recreation does not — and `mountAllEngines`
  skips remounting it. Runtime-only state (camera orbit, water sim,
  adaptive-quality rung, ...) living inside the still-mounted engine
  instance is preserved for free as a result. Publishes
  `data-gosx-engine-reused` on the mount element and emits
  `engine-reused-across-navigation` / `engine-remounted` telemetry per
  engine during a soft navigation. Selective (split-chunk) bootstrap mode
  is unaffected (unchanged dispose+remount behavior) — the reuse path
  currently only wires through the monolithic `bootstrap.js` runtime.
- Fixed the Firefox console warning "WEBGL_debug_renderer_info is deprecated
  in Firefox and will be removed. Please use RENDERER." firing on every
  WebGL Scene3D mount: `sceneReadWebGLRendererMetadata` now tries the plain
  `gl.getParameter(gl.VENDOR)`/`gl.getParameter(gl.RENDERER)` query first
  (modern engines increasingly return the real, unmasked string there
  directly) and only falls back to the `WEBGL_debug_renderer_info`
  extension when that plain query comes back masked (a well-known generic
  placeholder like "Generic Renderer"/"Mozilla"/"WebKit WebGL") or empty —
  keeping the extension path for older engines that still mask it.
- Fixed redundant `<link rel="preload" as="script">` hints for the scene3d
  feature bundle: the server's `PreloadHints()` always preloaded it
  alongside `BootstrapScript()` unconditionally emitting the SAME URL as a
  same-document `<script defer>` tag whenever a page has a Scene3D engine.
  The browser's preload scanner already discovers deferred scripts at full
  priority during HTML parsing, so the extra preload added nothing and
  tripped Firefox's "preloaded but not used within a few seconds" warning
  when a heavy boot delayed the deferred script's execution. `PreloadHints()`
  now skips any feature bundle URL `BootstrapScript()` will also emit as a
  `<script src>` tag; engines/hubs/islands (fetched by client-side JS, never
  server-rendered as script tags) are unaffected and keep their preloads.

## v0.33.2 (2026-07-19)

- Fixed the WebGPU render loop drawing dead frames forever on a persistent
  per-frame validation/OOM error (observed on Firefox/Windows under tight
  GPU memory: a post-FX/HDR-target allocation failed silently — WebGPU
  resource creation never throws synchronously — and the poisoned texture
  was reused every frame after, reporting "Buffer with '' label is invalid"
  with no recovery, black canvas). The engine now owns its own resilience
  ladder instead of relying on a page reload:
  - **Demote** (first response): after a streak of consecutive erroring
    frames, tear down the post-FX chain's GPU resources and retry raw
    rendering — the WebGPU renderer exposes `disablePostProcessing()` and
    `diagnostics().frameErrorStreak`/`.postFXDisabled`; publishes
    `data-gosx-scene3d-webgpu-postfx-demoted`.
  - **Fallback** (if raw rendering also keeps erroring after demotion): swap
    to the WebGL backend at runtime via the existing
    `fallbackSceneRenderer`/context-loss machinery (full re-mount on a fresh
    canvas, no page reload) with the new `webgpu-persistent-frame-error`
    reason, published via the existing renderer-fallback attrs.
  - `ensureFBOs`' post-FX target allocation is now guarded with an
    `out-of-memory` error scope: a failed allocation invalidates the cached
    texture (forces retry next call) and reports through the same error
    path instead of silently caching an invalid resource.
  - The WebGPU probe's fresh-adapter retry after a `requestDevice` failure
    (e.g. "Not enough memory left") now requests the browser's bare device
    defaults instead of repeating the same `requiredFeatures`/`requiredLimits`
    — a memory-tight browser is far more likely to grant a modest device
    than the exact over-specified request that already failed.

## v0.33.1 (2026-07-19)

- Fixed `sceneQualityLadderAdmittedGroups` returning the active QualityLadder
  rung's `layerGroups` array verbatim instead of the documented admit-all
  sentinel when that rung had no LayerGroups authored. `normalizeSceneQualityRung`
  always materializes `layerGroups` as an array (`[]` when none is authored,
  never `undefined`), and an empty array is truthy in JS, so
  `sceneFilterObjectsByQualityGroups`/`sceneFilterPointsByQualityGroups`'s
  `!admittedGroups` back-compat check treated it as "filtering is active" —
  and since `[].indexOf(anything)` is always `-1`, every tagged
  (non-empty `qualityGroup`) mesh/points entry was rejected while untagged
  entries still passed. Most visible when `QualityStartRung` pointed
  straight at an empty-LayerGroups rung: tagged entries vanished from frame
  one, before any promotion/demotion had run. Fixed at the source so init
  and promoted/demoted rungs behave identically, matching the documented
  "empty LayerGroups admits everything" semantics.

## v0.33.0 (2026-07-19)

- Fixed the QualityLadder governor (`sceneUpdateQualityLadder`) being
  effectively unpromotable on real browsers without GPU timestamp-query
  support (regular Chrome stable — the common case): the promote check
  required frame time below 0.7x the target, but the cpu-raf fallback's
  frame time floors at the display's refresh interval (~16.7ms @60Hz) even
  on a perfectly healthy page, so a vsync-locked session could never show
  "headroom" and stayed stuck at the boot rung forever (observed in
  production: post-FX stayed off after 13k+ frames at a locked 60fps; the
  headless test harness always granted GPU timing, masking the bug in CI).
  The governor now uses a source-aware promote rule: GPU-measured samples
  keep the original headroom check, while cpu-raf samples promote on
  sustained clean cadence instead (frame time not exceeding the target by
  more than 6% for the promote window) — demotion is unchanged for either
  source. The active rule publishes as
  `data-gosx-scene3d-quality-promote-rule` (`"gpu-headroom"` |
  `"raf-cadence"`).
- Extended the Scene3D quality ladder's layer-group gating to particle
  systems: `scene.Points` gains `QualityGroup` (mirrors `Mesh.QualityGroup`,
  lowered to `PointsIR.QualityGroup`/`qualityGroup`), and a new scene-level
  `Props.PointQualityGroups` (`pointQualityGroups`) maps a runtime-extracted
  points-layer NAME to a `QualityRung.LayerGroups` tag for point layers that
  cannot carry the field directly — most notably GLB-baked point layers
  extracted at runtime, matched by the same `material` field the
  named-material binding path already uses. The client filter (untagged
  always visible; no ladder or a rung with empty `layerGroups` draws
  everything; per-frame, no remount needed for a rung transition) now
  applies identically to points on both the WebGPU and WebGL backends. Added
  a `point-quality-skipped` stat (`data-gosx-scene3d-point-quality-skipped`)
  for entries the group filter dropped this frame; the existing
  point-draw-entries/instances/calls and point-authored-draw-* counters now
  reflect the post-filter set while continuing to report the authored-shader
  subset within it.
- Added `SCENE_CMD_SET_POST_UNIFORMS` (kind 14): a non-destructive escape
  hatch through the existing `handle.applyCommands([...])` dispatcher that
  shallow-merges `{ effects: [{ name, uniforms }] }` uniform patches onto
  already-installed named `CustomPost` passes without rebuilding the post
  chain — unlike `SCENE_CMD_SET_POST_EFFECTS`, it never touches
  `fragmentWGSL`/`vertexWGSL`/`shaderLayout` or reorders/drops passes.
  Patched values reach the GPU next frame on both backends automatically
  (neither the WebGPU nor the WebGL custom-post uniform upload path caches
  by value equality). Added `post-uniform-patches` and
  `post-uniform-patch-misses` stats (`data-gosx-scene3d-post-uniform-patches`
  / `-post-uniform-patch-misses`).
- Fixed the adaptiveQuality+QualityLadder console warning firing on every
  scene that authors a ladder alongside the ordinary `adaptiveQuality: true`
  opt-in (the framework's built-in full/balanced/survival presets, with no
  author-configured tier substance to actually strand). It now fires only
  when the author explicitly configured dprCap-tier profile overrides or an
  explicit requested tier alongside a ladder; otherwise it stays silent.

## v0.32.0 (2026-07-19)

- Reached water-demo parity with the evanw/jeantimex reference and beyond:
  restored the measured surface-mesh default (48) with every `?diag=1` cost
  knob live and test-pinned, unclamped caustic convergence with rim
  attenuation, object silhouettes darkening the caustics, sphere-wall
  contact AO, analytic soft object shadows (umbra/penumbra + PCF) replacing
  the flat disc, and batched sim+normal compute passes (3 -> 1 per tick).
- Added water at-rest gating: a settled pool skips simulation, normals,
  state copies, and caustics refresh entirely (energy-proxy + quiet-time
  hysteresis, instant wake on interaction) — a steady-state cost profile the
  always-simulating reference cannot match. Stats wiring fixed so the
  at-rest counters publish honestly.
- Fixed the WebGL water path rendering an opaque lid: hand-rolled uniform
  application now falls back to compiled Selena param defaults
  (causticIntensity) and binds the object-shadow sampler, restoring
  transparent, caustic-lit water on the GL backend.
- Removed a per-vertex CPU lighting pass that fed an unread buffer,
  unlocking glTF mesh objects (Rubber Duck: ~40 -> ~153 fps on reference
  hardware); all mesh objects benefit.
- Made water pointer interaction event-faithful: bounded multi-drop queue
  drains every pointer-move ripple per frame (fast strokes paint continuous
  trails) and fixed a pass-through gap that silently dropped object
  displacement events.
- Added the Scene3D quality ladder: `Props.QualityLadder` — bidirectional,
  work-based adaptive quality (post-effect sets, layer groups, budgets,
  cadence) that never reduces resolution; rung state published via
  `data-gosx-scene3d-quality-rung*` and `quality-rung-transition` events.
  Legacy adaptive tiers unchanged when no ladder is authored.
- Made `postFXMaxPixels` live-patchable via `updateSceneProps` without
  destroying compiled custom post passes; the live value publishes as
  `data-gosx-scene3d-postfx-max-pixels`.
- Added `scripts/water-visual-smoke.go`: a cross-platform (Linux/Dozen and
  Windows/D3D12) real-GPU visual + fps harness that renders the demo and
  the upstream reference side by side.

## v0.31.18 (2026-07-16)

- Added leaf (non-hierarchical) `Scale` to `scene.Mesh`: lowered as
  `ObjectIR.scaleX/Y/Z`, honored by the JS renderers (which already applied
  object scale), the native/wasm vertex path (with inverse-scale renormalized
  normals), CPU raycasting, and the strict IR schema. The zero value means
  unit scale, so existing scenes are byte-identical. Group hierarchical scale
  remains deliberately unsupported (worldTransform stays TRS-without-S).
- Made the native/headless path orthographic-aware: `engine.RenderCamera`
  gains ortho projection bounds (`left/right/top/bottom/zoom`) populated from
  authored orthographic cameras, and GPU pick rays use a parallel-ray
  orthographic branch instead of the perspective-only math.

## v0.31.17 (2026-07-16)

- Made TransformControls gizmos interactive: a pointer drag near an active
  translate/rotate/scale form reserves the gesture ahead of camera controls,
  runs axis-constrained drag math shared with the new pure-Go
  `scene.AxisDragParameter`/`scene.RingDragAngle` helpers, live-previews
  translate drags, and emits `gosx:scene3d:input` events with kind
  `"gizmo-commit"` ({target, mode, axis, phase, position/scaleFactor/
  angleDelta}) plus the new optional `Props.GizmoOutputSignal`. Editors apply
  the committed transform back through the existing
  `gosx:scene3d:commands` seam.
- Raised the bootstrap and scene3d bundle size budgets ~1% for the gizmo
  drag controller.

## v0.31.16 (2026-07-16)

- Exposed the world-space click ray on Scene3D pick results across both
  render paths: `PickResult` gains `RayOrigin`/`RayDirection` (set for hits
  and background clicks), the native path publishes
  `$surface.event.rayOriginX/Y/Z` and `rayDirX/Y/Z`, and the JS pick
  interaction detail carries the same six fields for hits. Editors can now
  run exact CPU pick confirmation against the same ray the live interactive
  camera used. JS-path background clicks do not yet carry a ray (named
  follow-up).

## v0.31.15 (2026-07-14)

- Restored one inward-facing open-vessel winding for box and rounded water
  pools while retaining depth-writing surfaces, hiding the exterior shell
  without bringing back overlapping water at the rim.
- Removed unused analytic sphere/box shading and unconditional projected
  texture samples from the Selena duck path; mesh optics now fetch only on
  ray hits and select the two targets required by the active mesh subtype.
- Made moving duck targets alternate independently from invalidation and obey
  adaptive retained-pass cadence, so balanced and survival tiers issue at
  most one projected target every two or three eligible frames.
- Expanded `?diag=1` with live duck RTT size, pass, draw, Selena, fallback,
  and cadence evidence for browser-side performance verification.
- Restored the duck's lazy-load boundary by removing eager glTF, binary, and
  texture preloads; those assets now transfer only after Duck selection.

## v0.31.14 (2026-07-14)

- Made adaptive Scene3D quality fall back to display-frame timing when a
  browser advertises timestamp queries but cannot encode or resolve them,
  preventing permanent `pending` telemetry from pinning expensive scenes to
  the full quality tier.
- Submit only the camera-facing side of WebGPU water heightfields outside the
  waterline crossing band, halving steady above-water surface vertex work
  while preserving both Selena above/below material paths.

## v0.31.13 (2026-07-14)

- Restored the box pool's upstream outward wall winding while retaining the
  rounded pool's inward-facing geometry, preventing the near box wall from
  disappearing and exposing water through the shell.
- Restored depth-writing water surfaces across Selena and built-in WebGPU
  paths for stable object/water intersections.
- Enabled adaptive water quality, reduced projected-object optical target
  pressure, and preloaded duck assets to avoid the 26 FPS selection cliff.

## v0.31.12 (2026-07-14)

- Restored upstream-style one-sided pool rendering across Selena and built-in
  WebGPU paths, hiding exterior wall backs while preserving the open interior.
- Distinguished active WebGPU rendering from optional timestamp-query support
  so Edge reports `active · timer unavailable` instead of `unsupported`.

## v0.31.11 (2026-07-14)

- Terminated rounded water surfaces at the pool's inner wall boundary across
  Selena WebGPU/WebGL output and the built-in WebGPU fallback, preventing
  displaced water from revealing or overlapping outside the rounded shell.
- Published WebGPU timestamp-query state and measurements to Scene3D
  telemetry so diagnostics distinguish measured GPU work from unsupported,
  pending, and failed timing rather than displaying a misleading dash.
- Updated browser-free interaction certification for the corrected vertical
  grab convention.

## v0.31.10 (2026-07-14)

- Made the managed water diagnostic lifecycle asset reliable under static
  route caching; the instrument now self-activates only for `?diag=1`.
- Corrected grab-mode vertical orbit direction so the scene tracks up/down
  pointer motion as directly as it already tracks left/right motion.
- Tightened water gesture arbitration with exact duck mesh picking and rounded
  pool coverage, keeping object movement, ripple painting, and pool orbiting
  distinct for the lifetime of each captured gesture.

## v0.31.9 (2026-07-14)

- Clipped Selena-authored above- and below-water surfaces to rounded pool
  boundaries, keeping the WebGPU and generated WebGL material paths aligned.
- Reused stationary complex-object reflection, refraction, clipped-reflection,
  and shadow targets after input invalidation, removing the rubber duck's
  persistent auxiliary-pass cost.
- Restored the water performance diagnostic overlay through GoSX managed page
  lifecycle loading at `?diag=1`, without adding page-authored JavaScript.

## v0.31.8 (2026-07-14)

- Fixed Selena WebGPU water surface draws to use the canonical finite integer
  vertex count instead of an undefined legacy property.
- Tightened the browser-free fake GPU harness to enforce WebGPU unsigned-long
  draw arguments, catching undefined, fractional, negative, and overflowing
  vertex or instance counts before deployment.

## v0.31.7 (2026-07-14)

- Fixed the WebGPU water runtime crash by removing a stale single-texture
  sampled-state path, retaining the defined ping-pong Selena state textures,
  and removing an undefined post-submit GPU timer reference.
- Added exact browser ray intersection for transformed instanced meshes,
  including stable instance IDs and typed pickability across Go, Scene IR,
  native traces, WebGPU, and WebGL.
- Made authored object picking take gesture priority over orbit controls and
  connected the Chinese Checkers scene directly to standard Scene3D input.
- Repaired the browser contract suite and managed-navigation script ordering so
  inert parsed script markers cannot suppress required runtime chunks.

## v0.31.6 (2026-07-14)

- Added framework-owned runtime surfaces, scoped DOM reconciliation, keyed
  streaming blocks, lifecycle telemetry, and typed server contracts so rich
  GoSX applications no longer need demo-authored JavaScript escape hatches.
- Expanded Scene3D with deterministic native previews, browser-free harness
  certification, exact BVH ray evidence, grab-direction orbit controls, and
  headless GPU diagnostics suitable for agent-operated authoring workflows.
- Upgraded Selena water rendering across WebGPU and WebGL from the same
  authored material sources, including independent surface topology, sampled
  state textures, adaptive quality profiles, and tighter physical normals.
- Rebuilt the Chinese Checkers showcase with authored Selena materials,
  detailed instancing, native preview telemetry, and a clearer outcome-driven
  docs homepage and demo catalog.
- Kept browser bundle generation in the pure-Go `cmd/buildbootstrap` pipeline
  while adding the new runtime surface modules to monolithic, lite, and
  selective runtime outputs.

## v0.31.5 (2026-07-14)

- Added the code-focused editor surface, externally supplied syntax spans,
  code navigation and multi-selection commands, CRDT-backed documents,
  actor-scoped history, and element-anchored remote cursor rendering.
- Added run-encoded text splicing, stable change-group identities, element-ID
  deletion and revival, and change-aware binary authorization for collaborative
  editing without whole-buffer replacement.
- Hardened collaboration reconnects with authoritative state reconciliation,
  capability refresh, authenticated binary splices, and host capability/CSRF
  forwarding for server-side code intelligence.
- Kept code-surface payloads isolated from prose, CMS, and diagram assets while
  preserving the existing Markdown++ editor behavior.

## v0.31.4 (2026-07-13)

- Added dedicated standard-Go WebAssembly engines with
  `engine.RuntimeGoWASM` and the browser-only `engine/wasm` registration,
  context, and lifecycle API. The client runtime boots each exact module URL
  once per document, capability-binds factories to that boot, supports reusable
  multi-component modules, creates independent mounts, and restores server
  fallback on failure or disposal.
- Added streaming WebAssembly instantiation with byte fallback, bounded
  factory-registration waits, page-generation cancellation, module-exit
  invalidation, structured load errors, and exact-once instance disposal across
  monolithic and selective bootstrap bundles.
- Production builds now emit a separate content-hashed standard-Go
  `wasm_exec` shim for Go-WASM engines, preserving the TinyGo constructor on
  mixed pages and omitting the TinyGo loader on Go-WASM-only routes. Managed
  navigation loads that shim through a CSP-safe DOM script before TinyGo and
  before runtime bootstrap.
- Added the `clipboard` engine capability, including server validation and a
  browser gate for `navigator.clipboard.writeText`.

## v0.29.5 (2026-07-11)

Production Scene3D, audio, collaboration hardening, and deployable content
collections. This release banks the full post-v0.29.4 range and makes the
gotreesitter documentation bundle self-contained in production.

- Shipped the performant Scene3D water demo with honest WebGPU/WebGL backend
  behavior, one lifecycle-aware scheduler, bounded simulation/caustics work,
  lazy Duck/glTF loading, production bundle gates, visual baselines, and
  hardware frame-time certification.
- Added the `scene.GameplayPostFX()` preset, real FXAA in both browser
  renderers, GPU-skinned Selena materials on WebGL, and typed scene audio,
  bus, clip, cue, and synth-patch authoring surfaces.
- Added live per-frame Selena context uniforms for camera, directional light,
  and ambient state, plus the `scene.Props.Audio` manifest seam used by the
  mounted client audio engine.
- Added inbound CRDT binary authorization while preserving authorized sync and
  read-only broadcast behavior.
- Stabilized hub, scheduler, and canvas lifecycle tests around protocol and
  completion barriers instead of sleeps or scheduler-yield assumptions.
- Fixed deployment bundles to stage a conventional project-level `content/`
  tree beside `app/` and `public/`, so server-rendered and prerendered content
  routes resolve from the same app-root layout in development and production.

## v0.29.4 (2026-07-06)

Fix: Scene3D client bootstrap dropped instanced-mesh cull fields —
`cullKernelWGSL`, `cullKernelEntry`, `cullRadius`, `cullBackend` — in
`normalizeSceneInstancedMeshEntry()` (`client/js/bootstrap-src/10-runtime-scene-core.js`).
The function rebuilt each `instancedMeshes` scene entry into a whitelisted
object and never carried these four fields forward, even though the Go scene
types (`scene.InstancedMeshIR`) and the manifest JSON carry them end-to-end.
Consequence: `updateInstancedCullSystems` in `16a-scene-webgpu.js` always saw
`mesh.cullKernelWGSL === undefined` and never created a GPU cull system, so
WebGPU GPU-cull systems were never created and `cullSurvivors` telemetry
stayed `{}` forever — even after the v0.29.x shaderLib-dedup inflation
(`cullKernelWGSLRef` → `cullKernelWGSL`) ran. The normalizer now carries all
four fields through, mirroring the existing `shaderSource`/`shaderSourceFiles`
whitelist pattern. (#33)

## v0.29.3 (2026-07-06)

Fix: `/gosx/relay.js` was emitted by `island.EnablePreviewBootstrap` but never
staged, hashed, or served by the asset pipeline, so any app that turned on
preview bootstrap shipped a 404 for the relay script. `relay.js` is now wired
through the same path as every other runtime asset: the build manifest embeds
it, `gosx build`/`gosx dev`/`gosx export` stage and hash it alongside the rest
of the runtime bundle, and the server's runtime-asset resolvers serve it (with
regression tests covering manifest, build, and server resolution). (#31)

## v0.29.2 (2026-07-05)

Maintenance release: repo health, version truth, and changelog backfill.

- Fixed native `go build ./...` failing on `client/wasm`: a build-tagged
  `main_stub.go` (`!js || !wasm`) gives the WASM-only main package a native
  no-op entrypoint while preserving its native unit tests.
- Fixed `internal/version` constants, which had been stuck at v0.25.3 across
  four releases; `gosx release check` now validates against the real tag.
- Updated README and MODULES.md to the `m31labs.dev/gosx` module path and the
  current release; backfilled CHANGELOG headings for every release from
  v0.25.4 through v0.29.0 (v0.29.0 marked retracted).
- Ignored `go.work`/`go.work.sum` so local workspace files stay out of the
  module.

## v0.29.1 (2026-07-02)

Video player primitives: audio tracks, seekable/live edge, quality levels,
preference persistence, and picture-in-picture + input lock.

The built-in video engine (`server.Video`, `//gosx:engine video`) gains five
additive capabilities, all opt-in and none renaming or removing an existing
`$video.*` signal:

- **Audio tracks** — output signal `audioTracks` (id/index/label/language/
  active), sourced from hls.js `audioTracks`/`hlsAudioTracksUpdated` when
  attached, else native `video.audioTracks`. Input signal `audioTrack`
  (index or id; empty/`-1` = default) applies via `hls.audioTrack` or native
  `AudioTrack.enabled`. The existing `VideoProps.AudioTrack`/`AudioTracks`
  server props now flow through as the initial selection.
- **Seekable / live edge** — output signals `seekable` ([start, end] of the
  last seekable range), `isLive` (from hls.js level details or
  `duration === Infinity`), and `liveEdgeLag` (seconds behind the live edge,
  `null` when not live). Updated alongside `buffered` on `timeupdate` and the
  newly-added `progress` listener.
- **Quality levels** — output signals `qualityLevels` (index/height/width/
  bitrate/name/active) and `qualityLevel` (-1 = auto), from hls.js
  `levels`/`hlsLevelSwitched`. Input signal `qualityLevel` applies via
  `hls.nextLevel` (not `currentLevel`): `nextLevel` switches at the next
  fragment boundary without flushing already-buffered media, avoiding a
  visible stall on a user-driven quality change.
- **Preference persistence** — new server props `VideoProps.PersistPrefs`
  (bool) / `PersistKey` (string namespace; either enables it) opt the engine
  into persisting volume, muted, rate, subtitleTrack, audioTrack, and
  qualityLevel to `localStorage` under `gosx:video:<key>:prefs` and restoring
  them on mount through the normal signal path, so islands observe the
  restored values the same way they'd observe an island-set one. All
  localStorage access is guarded for private-browsing/storage-disabled
  contexts.
- **Picture-in-picture + input lock** — new `command` values `enter-pip`/
  `exit-pip`/`toggle-pip` (feature-detected, degrade to the `error` signal
  when unsupported) and output signal `pip`. New server prop
  `VideoProps.LockInput` (bool; also auto-on whenever the engine is locked to
  a "follow" sync session) makes the engine swallow click/dblclick/space/
  Enter transport interaction on the `<video>` element and suppress native
  controls, exposing output signal `inputLocked`.

## v0.29.0 (2026-07-02) — retracted

Retracted minutes after tagging: the commit included a stray shell-redirect
artifact (a file whose name was itself a shell error, `ource line refs:n'`)
that broke Go module zip fetches for this tag. v0.29.1 above is the
re-release with that one file removed and no other code changes — its video
player primitives entry is the headline feature of this code drop. (No
`retract` directive is present in `go.mod`; the module proxy simply serves
v0.29.1 for consumers who resolve the latest tag.)

The rest of the range since v0.28.0 that v0.29.1's entry doesn't cover:

Scene3D grows a native water simulation: a `waterSystems` IR schema, WGSL
compute shaders for simulation/drop-seeding/object displacement, and
vertex/fragment passes for surfaces, caustics, and reflections, backed by new
ray-plane/ray-sphere/ray-AABB intersection helpers in scene math. The demo
then converges onto Selena — all 9 render passes and 5 compute kernels run
through the generic descriptor-driven Selena pipeline/bind-group path instead
of hand-written WGSL — and closes out with a WebGL2 rounded-corner pool and
e2e coverage. A pure-Go port of `mapbox/earcut` (ISC-licensed, zero
dependencies, zero CGo, WASM-verified) adds polygon triangulation for the pool
geometry. Follow-up fixes restore `waterColor`/`normalScale` uniforms on the
WebGPU Selena passes, fix flattened normal shading on floating objects,
stop a per-frame mesh re-upload so drags now splash the water, and fix a
`ReferenceError` in Scene3D label layout under split runtime+feature bundles.

The client bootstrap gains a declarative-engine-signals layer: a declarative
actions module (`data-gosx-action`/`data-gosx-set`/`data-gosx-submit-on` event
delegation, with a fetch-settle fix so submit buttons re-enable regardless of
response status) and a declarative server-fragment regions module (HTML
fragment swapping, an `__gosx_subscribe_shared_signal` bridge for observing
signals, and a `data-gosx-region-allow-empty` attribute for fetching past an
empty linked signal). Scene3D picks up a live gizmo mode toggle driven by a
shared signal (no reload needed to flip the transform-controls ring
visibility), declarative `<script type="application/json"
data-gosx-scene-commands>` payloads broadcast to mounted `GoSXScene3D`
engines, camera/selection scene signal props with hub output bindings
(`direction:out`), and a P5 cursor-signal cleanup that collapses separate x/y
publishes into one structured `{x, y}` signal. `App` gains a `HeadDecorator`
mechanism, used to attach the CSRF token to mutating declarative-actions
requests via a `<meta>` tag instead of requiring app code to wire it by hand.

`cmd/gosx` island discovery is refactored into its own `island_discovery.go`
and learns to resolve `.gsx` component tags that reference imported Go
packages (via `go list`), not just same-package components, deduplicating the
build/dev compilation pipelines in the process.

Smaller fixes in the range: a hub data race on closing client channels
(guarded `trySend`/`tryBinarySend` helpers plus a `closed` flag under the
client mutex), and the gsx transpiler inlining `Node`/`[]Node` values in
`Expr` directly instead of dumping their struct representation.

## v0.28.0 (2026-06-24)

Deterministic motion core, unified with the Scene3D render/perf path.

The 51-commit `feat/unified-motion-core` branch lands as the new `motion`
package: a self-contained animation IR and evaluator with deterministic
spring integration, easing functions (including per-key ease overrides),
keyframe timelines with stagger scheduling and a reduced-motion policy,
procedural generators (including a `GenOscillator`), quaternion slerp/
normalize, CUBICSPLINE glTF interpolation, and a `Mixer` for crossfading
animation clips. A zero-allocation `WriteBuf` and target/prop-ID interning
keep per-frame writes off the heap, wire serialization carries programs
across the WASM↔JS boundary, and a new motion runtime manages programs on
both sides (with WASM bridge exports and a `test-motion-parity` build
target). Motion reaches beyond object transforms to material uniforms
through a new `TargetMaterial` kind, so per-mesh shader parameters can now
animate the same way transforms do. The native `render/bundle` package and
client VM both move from nlerp to slerp for rotation interpolation, and
Scene3D gains a motion facade for spin handling, a WASM motion seam for
transform/material-uniform updates, and per-object clip animation with a
client-side TRS evaluator and mixer bridge for glTF `MODEL` animations.
Golden regression tests lock down the evaluation semantics end-to-end.

The 6-commit `perf/scene3d-slices` branch merges on top, with motion's
semantics kept as the source of truth per the integration's conflict
resolution: a per-object world-bake cache for static geometry, per-frame
lighting-color caching, hoisted uniform staging buffers, material/geometry
cache hoisting, and optimized float formatting in the static-pass-key hash —
all grafted around `spinQ`/`clip` evaluation computed once per object rather
than changing what gets rendered.

Finally, any Selena material declaring `param time : float` now automatically
receives the current per-frame clock, exactly like `mvp`/`normalMatrix`, on
both the WebGL2 and WebGPU backends. This lets declarative Scene3D scenes
(`programRef: ""`) do time-driven in-shader animation — glow, pulse,
palette tint — without loading the Go/WASM motion runtime, which stays
reserved for islands and shared-runtime pages.

## v0.27.4 (2026-06-23)

Follow-up to the two same-day low-power detection fixes below: the
duplicated `lowPower`/`constrainedHardware` hardware checks are consolidated
behind a single `gosxLowEndHardware` helper (both signals now derive from one
source of truth), with a regression test guarding against the checks
drifting apart again.

## v0.27.3 (2026-06-23)

Fix constrained-hardware detection to require both low memory *and* few CPU
cores before flagging a device as constrained, so capable phones are no
longer downgraded on a weak memory signal alone (`lowPower`/`reducedData`
remain explicit overrides).

## v0.27.2 (2026-06-23)

Fix low-power detection: the memory and core-count checks now gate to the
low-power GPU path with AND instead of OR, resolving mobile Chrome's privacy-
rounded `deviceMemory`/`hardwareConcurrency` values falsely flagging capable
phones as low-end. `AdaptiveQuality` runtime scaling still handles hardware
that's genuinely slow at runtime.

## v0.27.1 (2026-06-23)

Dependency update: `m31labs.dev/selena` moves from v0.1.1 to v0.2.0 and the
temporary local `replace` directive is removed.

## v0.27.0 (2026-06-23)

GPU compute/cull infrastructure, plus two new packages.

A `ComputeExecutor` interface lets headless GPU tests register compute
pipeline executors dynamically, and `CompressInstancedTransforms` compresses
instanced transforms for cheaper upload. GPU cull telemetry follows: a
staging-buffer async readback captures survivor counts, gated behind
`__gosx_scene3d_cull_telemetry` and throttled to every 30 frames to avoid GPU
stalls, aggregated for tooling through `window.__gosx_scene3d_telemetry()`.
Accompanying fixes: a projective-shear bug in instanced mesh transforms, a
`CompressedArray` serialization bug that dropped a zero `maxVal`, static
instance buffers now cached to avoid GC churn, the WebGPU frustum-planes
helper bridged into the split bootstrap chunk, an instanced-mesh count
fallback fix, telemetry poll ordering and flat-material-unlit fixes, a
WebGPU-premature-fallback-to-painter fix, and a WebGPU probe-timing fix so
capability checks wait for adapter/device init.

Two new packages: `query` adds type-safe URL query-parameter binding
(`Decode`/`Encode` against `query`-tagged structs, plus `RouteContext.
QueryInto`), and `machine` adds a typed, signal-backed finite-state machine
for GoSX islands — guards, actions, and entry/exit hooks through a fluent
chainable API, replacing ad hoc boolean flags and effect chains.

## v0.26.0 (2026-06-15)

CanvasBoard's WebGPU path grows authored shader pipelines and GPU-driven
instancing, continuing the ortho-2D board work from v0.25.11.

Boards gain authored shader pipelines with a WebGPU backend across the
renderer/scene/build/canvasboard layers, shader-lib deduplication for scene
IR, HTML overlay sync with inline editing, and a `BoardText` material for
labels (with matching WebGPU glyph rendering). A Y-down projection plus cull-
mode override replaces the board's older ad hoc `FlipY`/`CullMode` material
overrides once the new GPU instanced-cull system lands, and a board-thumbnail
LOD fix stops sprite smearing.

`InstancedMesh` picks up GPU cull fields, `shaderLib` hoisting, and a
`SpreadProps` method. The browser runtime adds a GPU instanced-cull system
(slice 2) plus a WebGL2 CPU cull fallback with shared plane math for devices
without compute support.

## v0.25.11 (2026-06-10)

CanvasBoard's ortho-2D boards get a native WebGPU rendering path, and Selena
materials extend to skinned meshes.

New orthographic-2D matrix utilities in scene math and the WebGPU renderer,
a zero-copy adapter so ortho-2D board bundles route through the WebGPU scene
path, GPU geometry attachment for 2D canvas boards, a board fill material
with embedded Selena source (plus a dedicated `BoardFill` Selena shader),
board lines/sprites expanded into GPU quads, a DOM label overlay, and WebGPU
backend routing for canvas2d boards generally. Smaller fixes along the way:
sprite materials given a white base color for correct PBR shading, and a
canvas-resize skip-frame logic fix. A validation harness plus budget/spike
tests (including a golden ortho-camera MVP-matrix test and a headless PNG
render test) cover the new path.

Selena custom materials can now render on skinned meshes, using slot-0
skinned positions, with matching test coverage. Custom compute-particle
payload kernels are also supported for scene particle systems, and the
WebGPU scene rendering pipeline picks up a general update alongside this
work.

## v0.25.10 (2026-06-04)

`scene.SelenaUniforms` converts tagged Go structs or maps into host Selena
uniform overrides, supporting `selena`/`json`/lower-camelCase field naming
with `selena:"-"` exclusion, and deep-cloning slices/arrays so runtime
mutation can't leak back into the uniform source.

## v0.25.9 (2026-06-04)

`scene.CompileSelenaBundle` parses a `.sel` source once and compiles multiple
named materials from it, backed by a new `SelenaCompiledMaterial` type and a
shared helper that `CompileSelenaMaterial` now also uses — cutting
duplication between the single- and multi-material compile paths.

## v0.25.8 (2026-06-04)

Two VDOM reconciliation fixes for the client VM. Child reconciliation now
splits into a shared-prefix, tail-removal, and tail-creation pass, with a
`mergeAdjacentText` step that collapses consecutive text nodes to mirror
browser hydration behavior — fixing index shifts and node-count mismatches
when patches applied against the live DOM. Unkeyed reconciliation is then
optimized to a two-pointer identity diff over each child's key/source,
with an index-based fallback when identities aren't unique, fixing
cascading mismatches when a conditional toggled in the middle of a sibling
list.

## v0.25.6 (2026-06-04)

The IR lowerer adds conditional-rendering support for JSX operands:
`{cond && <jsx>}` and ternaries with JSX branches now lower into
`NodeConditional` subtrees via new `lowerConditionalExprContainer`/
`buildIfComponent` helpers, instead of being handed to the island
expression DSL as raw text (which can't parse JSX). Plain-value ternaries
without JSX still lower as expression holes for the DSL to evaluate.

## v0.25.5 (2026-06-04)

The grammar adds ternary conditional support inside text-child containers,
with operator precedence loose enough to associate with `||`.

## v0.25.4 (2026-06-04)

`signal.Computed` now lowers identically to `signal.Derive` as a derived
signal in the IR, aligning the frontend with the documented reactive-signal
API. Separately, the browser runtime executes `shaderBackend: "selena"`
materials natively — cached GLSL programs, uniform uploads, texture binding,
and mesh attribute setup in the WebGL path, with a matching WebGPU pipeline
and bind-group path — instead of falling back to the PBR renderer, and
excludes Selena materials from the legacy custom-WGSL fallback detection.

## v0.25.3

Scene3D now has Selena as its native shader authoring backend.

`scene.CompileSelenaMaterial` compiles `.sel` source into a Scene3D
`CustomMaterial`, emitting GLSL for WebGL, WGSL for WebGPU, descriptor-backed
uniform defaults, and the Selena binding layout. The shader backend/layout
metadata now travels through SceneIR, named material profiles, RenderBundle, and
the browser runtime material normalizer so the full Scene3D path preserves the
descriptor needed by WebGPU/WebGL shader execution.

GoSX now consumes the published GPU triad releases directly:
`m31labs.dev/selena v0.1.1`, `m31labs.dev/prism v0.1.2`, and
`m31labs.dev/eos v0.1.4`. The render/gpu and render/compute comments now name
the current triad ownership explicitly: Selena for presentation shaders, Elio
for render-coupled compute, and Eos for inference on the shared GoSX GPU device
and resource bus.

## v0.25.2

CSRF protection now accepts the token from `multipart/form-data` submissions.

The `session.Protect` middleware previously read the synchronizer token only from
the `X-CSRF-Token` header or — for non-JSON requests — from `r.Form` after
`r.ParseForm()`, which does not parse multipart bodies. Client runtimes that
submit a form via `fetch` with a `FormData` body (e.g. the gosx-cms studio
workbench's state runtime) therefore had their `csrf_token` field ignored and
were rejected with 403, breaking in-browser Publish/Save/Discard actions. The
guard now reads the fallback token via `r.FormValue`, which parses multipart as
well as url-encoded bodies — a strict superset of the prior behavior (header and
JSON-skip paths unchanged; missing/invalid tokens still rejected).

## v0.25.1

Dependency migration: the build's `manta` tool anchor was replaced with `eos`
(tagged at the corresponding `go.mod`/`tools.go` update; no library behavior
change).

## v0.25.0

Video playback: selectable audio tracks, bitmap subtitle cues, and resilient HLS.

`server.Video` gains multi-audio-track support (`VideoAudioTrack`, `AudioTrack` /
`AudioTracks` props) so a player can enumerate and select among embedded audio
streams, with the file-router (`route/fileprogram`) wiring the `audioTrack` /
`audioTracks` attributes through. Subtitle handling adds bitmap (image-based) cue
parsing alongside text cues. The client video runtime adds HLS fatal-error
recovery — network errors restart loading, media errors call `recoverMediaError`
— and a muted-autoplay retry so a blocked autoplay falls back to muted playback
instead of failing. Also consolidates the client bootstrap/runtime updates
accumulated since v0.24.0 (tags v0.24.1–v0.24.3, which shipped without changelog
entries).

## v0.24.0

Scene3D WebGPU honesty gate.

Scene3D backend selection is now Go-authoritative. A `scene/capability` matrix
maps each backend-constrained feature (skinning, image-based lighting, GPU
picking, custom WGSL/GLSL materials, dashed lines, compute particles) to the
backends that implement it today, and scene lowering computes a per-scene
`backendCaps` verdict — capable backends (best-first), per-backend degraded
features, and reasons — that is serialized into the scene wire format under
`scene.backendCaps`. The browser runtime now *obeys* this verdict when choosing
WebGPU vs WebGL vs Canvas2D instead of computing its own ad-hoc feature gap, so a
scene that uses a WebGPU-unsupported required feature (for example a skinned
glTF) deterministically falls back to WebGL with a recorded reason instead of
silently rendering incorrectly (previously: bind pose on WebGPU). Image-based
lighting and dashed lines degrade gracefully on WebGPU; skinning and active GPU
picking force WebGL.

`gosx scene certify --backend <webgpu|webgl|canvas2d> <scene.json>` checks a
serialized scene against a target backend and, with `--strict`, exits non-zero
when that backend cannot render it — naming the excluding feature. `scene/inspect`
now derives its backend intent from the verdict rather than a hardcoded list, and
the `scene/schema` document carries `backendCaps`. A drift-guard test ties the Go
capability matrix to per-renderer `*.capabilities.json` manifests so the two
cannot silently diverge. Skinned-GLB detection uses the asset pipeline's glTF
skin probe at build time, with a runtime backstop for dynamically loaded models.

The native Go renderer (`render/bundle` / `render/gpu`) is unchanged and remains
the SSR / headless / thumbnail oracle; the browser runtime stays the JS renderer.

## v0.23.2

`ContextHostReceiver` dual-keys JSON keys with PascalCase aliases so Go-tag-mapped
fields (`json:"nodes"` → field `Nodes`) resolve through `OpFieldGet` without
struct-tag awareness in the VM.

## v0.23.1

`ContextHostReceiver` for surface props decoding. Completes the `ctx` side of the
bytecode-engine browser hydration bridge — surfaces using `ctx.PropsInto(&props)`
now populate from the per-mount `propsJSON` via Y.C in-place mutation + Y.G eager
zero-init.

## v0.23.0

Bytecode-engine browser hydration pipeline (PR #19). JS-side fetcher + WASM
hydrate entry points + DOM event dispatcher + rAF tick + dispose lifecycle.
Completes the VM-unification arc at the architecture level.

## v0.22.1

Y.G rAF scheduler (PR #18). Adds the Canvas VM host receiver bridge:
`CanvasHostReceiver` bridges bytecode handlers to the Canvas API, `StartLoop`
injects VM closures into the canvas animation loop for rAF scheduling, with
`Dispose`/`RunFrames` for teardown and deterministic tests; `BindCanvas`
convenience helper for VM hydration; `NewHostClosure` test helper.

## v0.22.0

Slice Y.G closes the AST-compiler Y initiative (PR #17). New `OpClosure` opcode +
`ClosureVal` value kind + `InvokeClosure` host entry; eager struct zero-init for
nil-`Fields` propagation. `graph_surface.go` lowers to 0 issues end-to-end (Mount
handler included).

## v0.21.0

`internal/buildsurface` deletion (PR #16). Removes the per-component WASM compile
path and the `surface=wasm` escape hatch. ADR 0005 closed.

## v0.20.0

Module path rename (`m31labs.dev/gosx`) + Phase 1 unification + Phase 2
CanvasBoard + Phase 4 expression breadth + AST-compiler slices X.A–X.D +
cross-frame postMessage signal relay (ADR 0009).

## v0.19.0

Module path migration: `github.com/odvcencio/gosx` → `m31labs.dev/gosx`. First
release under the new vanity import path. Functional changes vs v0.18.32 are
limited to the module declaration; all public APIs are unchanged. Consumers
update their `go.mod` and rewrite imports; the `github.com/odvcencio/gosx` path
remains resolvable for pinned consumers up to v0.18.32.

## v0.18.30

Scene3D production inspection release.

This release adds release-truth automation through `internal/version` and
`gosx release check`, so README, changelog, CLI version output, and CI tag
context can be checked against the same current-version source.

Scene3D now has a machine-readable certification matrix in `scene/cert` plus
`gosx scene certify`, including a strict gate for the current public feature
floor. The new `scene/schema` validator and `gosx scene validate` command add
strict SceneIR checks for duplicate IDs, primitive parameters, HTML texture
fallbacks, texture budgets, target references, post-FX/shadow caps, and schema
identity. `gosx scene inspect` reports feature use, diagnostics, fallback
metadata, asset inventory, estimated GPU memory, and scene-budget results for
SceneIR files and app directories.

The browser runtime now exposes a read-only Scene3D debug API at
`window.__gosx_scene3d_debug`, with surface listing, diagnostics, feature
matrix, GPU-resource summaries, frame capture, and last-pick inspection. The
typed scene surface gained `Inspector`, and `gosx dev --scene-inspector` enables
the inspector overlay for all Scene3D mounts served by the dev proxy. The
inspector reports backend state, render-loop status and reason, viewport,
draw/material counts, HTML texture readiness, diagnostics, and pick targets.

HTML surface authoring is more explicit: `HTMLDOM`, `HTMLTexture`, and
`HTMLPortal` are formal modes, and `HTMLSurface` can carry custom fallback
content and fallback reasons through SceneIR, legacy props, and canonical IR.
Texture-backed HTML validation now keeps accessible fallback content and texture
budgeting visible in tooling.

## v0.18.29

Scene3D native WebGPU release.

This release makes the native Scene3D path substantially more complete across
the shared IR, engine VM, browser runtime, WASM bridge, and Go WebGPU bundle
renderer. Built-in primitive generation now covers cube/box, plane/quad,
pyramid, sphere, cylinder, cone, and torus with parameterized native geometry,
buffer tests, and backend aliases.

The native renderer now executes major WebGPU features directly: SSAO, DOF,
vignette, color grade, tone-map modes, textured surfaces, world lines,
top-level primitive animations, physical PBR material fields, decoded raster
texture ingestion, surface UV picking, and world-object mesh buffers with
shadow participation. The WASM bridge can register decoded RGBA textures by
key, so browser hosts can feed image/canvas/video/HTML texture pixels into the
native renderer without a JavaScript scene graph.

Scene3D's authoring and runtime contracts also grew: optional SceneIR schema
identity, broader server-driven diff coverage, HTML/HTMLSurface and texture
lifecycle metadata, structured diagnostics, richer asset planning, named
materials for instancing, and structured pick signals with local/world/UV hit
metadata. Browser WebGPU/WebGL parity was tightened for point sizing, physical
materials, post-FX, primitive geometry, GLB/model commands, and HTML surface
fallbacks.

## v0.18.28

Scene3D collaborative camera handle release.

Mounted `GoSXScene3D` engines now expose `getCamera()` and `setCamera(camera)`
on their engine handle. The handle reports the active camera after built-in
orbit/fly controls, scroll-camera offsets, and runtime camera overrides have
been applied, and `setCamera` re-seeds built-in controls so editor shells can
follow another collaborator's view without reaching into runtime internals.

Scene3D also emits `gosx:engine:scene-camera` when the active camera changes.
This gives applications a stable, declarative event stream for camera presence
and multiplayer viewport following while preserving the existing `applyCommands`
path for scene mutations.

## v0.18.27

GSX typed component authoring release.

The transpiler now performs a prepass over `.gsx` files to discover local
component prop parameter types before lowering markup. Local components that
take a concrete props struct now receive keyed struct literals instead of
`gosx.Props(...)`, while existing `gosx.AttrList` components keep the attr-list
calling convention. Typed component spread attributes now fail with an explicit
transpile error instead of producing invalid Go.

Dotted GSX tags now lower as components when their final segment is exported,
so tags like `<Demo.ThemeSwitcher />` no longer become literal
`"Demo.ThemeSwitcher"` HTML elements. The same path recognizes imported
`github.com/odvcencio/gosx/ui` tags and emits typed `ui.*Props` literals,
including `BaseProps` and extra attrs, so apps can write `<ui.Button ...>` and
`<ui.Stack ...>` directly in `.gsx` without local attr-list bridge wrappers.

## v0.18.26

Production Scene3D slice for browser-native modeling apps.

This release turns the WebGPU Scene3D path into the default high-end route for
typed scenes while keeping WebGL and canvas fallback behavior intact. Scene3D
now declares WebGPU as a default capability and exposes `PreferWebGPU` for
callers that want the renderer planner to try the WebGPU backend first. The PBR
WebGPU shader no longer trips Chrome/Dawn's uniform-control-flow validation
around shadow compares, which removes the warning Kiln hit while validating
hardware WebGPU through Windows Chrome from WSL2.

Model and animation authoring picked up the controls needed for serious editor
work. `scene.Model` and lowered mesh IR now carry `AnimationSeq`,
`AnimationSpeed`, `AnimationWeight`, `AnimationFadeInMS`,
`AnimationFadeOutMS`, and loop updates all the way into the runtime. The client
animation mixer handles option updates on active clips, clamps invalid numeric
values, and tolerates missing skin/joint data without falling over. The README
Scene3D section documents the expanded model controls.

Scene3D also has a first server-driven mutation surface. `scene.DiffCommands`
and `scene.DiffPropsCommands` produce the browser command protocol for object,
label, sprite, and light create/remove/replace operations, so a Go hub can send
compact live scene updates instead of replacing a whole page payload. The
runtime tests now cover the command bridge, replay sequencing, animation fade
behavior, and WebGPU/WebGL backend selection.

The production build path now understands authored 3D assets. `gosx assets plan`
and `gosx build` inventory GLB/glTF, KTX2, HDR/EXR, raster textures, audio,
USDZ, and WGSL files into `scene-assets.json`, including KTX2 upload metadata,
planned meshopt/Draco/TurboQuant variants, IBL prefilter targets, audio
transcodes, and shader optimization actions. The build manifest exposes that
report summary for deploy and tooling integration, and offline bundles carry the
report when present.

Runtime asset packaging gained a Stripe bridge and a safer managed-script
loading mode for third-party browser boundaries. GoSX now ships
`stripeui` server components, `client/js/stripe-bridge.js`, DOM-loaded managed
scripts, static export/runtime asset mapping for `/gosx/stripe-bridge.js`, and
hashed build-manifest entries so checkout surfaces can use Stripe.js directly
without routing secure input through the Go app.

## v0.18.25

Professional WebGPU and production-hardening release.

This release buckets the current sweep into five concrete outcomes: WebGPU is
now a first-class capability contract, Scene3D has more WebGPU-native
presentation coverage, the game/runtime layer has more production-oriented
assets/input/audio affordances, high-risk framework subsystems have executable
proof instead of confidence claims, and the repo has safer tooling around large
structural analysis.

WebGPU moves from a backend preference to a negotiated runtime surface.
Scene3D now performs an adapter plus device probe, negotiates optional features
up front, snapshots adapter/device limits, listens for device loss, and exposes
diagnostics for tooling and mount-state inspection. Engines and compute
islands can require precise WebGPU capabilities such as
`webgpu:timestamp-query`, `webgpu:shader-f16`,
`webgpu:texture-compression-bc`, and `webgpu:subgroups`, and can also gate on
limits such as `webgpu:limit:maxTextureDimension2D>=4096` or
`webgpu:adapter-limit:maxTextureDimension2D>=8192`. The selective runtime now
waits for the async WebGPU probe before judging those requirements, and the
split engine/island chunks share the same capability helper path.

Scene3D's WebGPU path now covers more of the real presentation surface instead
of falling back for common professional scenes. Instanced meshes render through
instance-rate matrix/color buffers, instanced shadow casters use WebGPU-native
shadow pipelines, world/clip-space lines use dedicated color pipelines, thick
world lines expand on-GPU into screen-space quads, textured plane surfaces stay
on WebGPU, and tier-aware MSAA render targets resolve cleanly through both
direct canvas and post-processing paths. Mounts expose renderer diagnostics via
`data-gosx-scene3d-webgpu-*` attributes, and tests assert WebGL/WebGPU command
parity for the shared SceneIR.

The game layer picks up reusable production affordances for interactive 3D
experiences, not just toy game loops. Asset manifests now support ordered,
capability-gated variants so an app can prefer WebGPU/KTX2/high-quality assets
while retaining WebGL/mobile fallbacks. Audio playback events carry positional
WebAudio fields, input bindings include pointer buttons, game profiles expose
Web3D/fighting-game defaults, and Scene3D mount helpers carry the same runtime
asset/audio/capability metadata into engine configs.

Proof-hardening pass for the red/yellow risk zones.

Production error surfaces are now checked instead of panic-first for the
remaining framework hygiene gaps. File/dir route module helpers, component
registry helpers, engine factory registration, desktop bridge registration,
CRDT document construction, session `MustNew`, docs-demo room/presence helpers,
and route mux registration now return errors or inert fallbacks instead of
crashing. `route.BuildChecked` exposes route-pattern conflicts directly, while
`Build` degrades to a 500 handler for compatibility. Starters, docs templates,
examples, README snippets, and apptest helpers now use the checked startup path
where build/configuration failures should stop the app before serving traffic.

Production runtime builds now require TinyGo instead of treating it as a
best-effort optimizer. `gosx build --prod` fails fast when `tinygo` is not on
`PATH`, no longer falls back to standard-Go WASM after TinyGo compile failures,
and requires TinyGo's own `wasm_exec.js` when the runtime was TinyGo-built.
Development builds keep the standard-Go WASM loop for fast local iteration.
`make build-runtime` now uses TinyGo for both the full and island-only runtime
artifacts, and CI installs TinyGo before exercising that production build gate.

Desktop remains Windows-first, but macOS now has explicit cross-compile proof:
`make test-desktop-macos` compiles the `desktop` package and `cmd/gosx` tests for
darwin/amd64 and darwin/arm64, `make build-desktop-macos` emits macOS CLI
binaries, and `make ci` includes both gates. The macOS native webview backend
still returns `desktop.ErrUnsupported`; this change is a portability guardrail,
not a support claim.

Runtime cold-start proof tightened for island-heavy apps: production builds now
emit a TinyGo `gosx-runtime-islands.wasm` variant alongside the full runtime.
The build applies the slim tags (`gosx_tiny_runtime` plus
`gosx_tiny_islands_only`) so island-only and compute-island-only routes can
select a smaller WASM runtime from the build manifest while shared-engine routes
continue to receive the full runtime. Build outputs write `.gz` sidecars for
immutable hashed assets when compression wins. The GoSX runtime asset server
serves those sidecars when clients advertise gzip, preserving the original
content type and avoiding dynamic compression on hot runtime files. `gosx size`
now reports exact gzip bytes and separate full-runtime versus islands-runtime
cold-start profiles so the split is visible in CI/release artifacts instead of
hand-measured after the fact.

Auth/session now makes the documented encrypted-cookie and key-rotation contract
real: sessions can be AES-GCM encrypted, previous secrets are accepted for
zero-downtime rotation, legacy signed cookies are refreshed onto the current
encrypted format, tampered cookies are rejected, and CSRF/OAuth/WebAuthn secret
comparisons use fixed-size constant-time hash comparisons. The session tests
now cover tamper rejection, encrypted payload opacity, previous-secret refresh,
JSON CSRF header failures, and a fuzz entrypoint for malformed cookie decoding.
Danmuji specs now add scenario coverage for legacy/encrypted/rotated cookie
envelopes and a generated native Go fuzz harness for arbitrary cookie values.

CRDT list ordering now normalizes from the causal insert tree instead of remote
arrival order, fixing a partition convergence bug for concurrent sequence
chains. New tests cover partitioned concurrent text edits, large partitioned
history sync, and tombstone persistence across save/load followed by future
merges. Danmuji adds table-driven partition-size scenarios, a bounded
property check for two-actor insert convergence, and a generated fuzz harness
for arbitrary saved-document bytes.

Physics adds conservative CCD for fast sphere/capsule bodies against static
plane/sphere/box colliders. The physics suite now proves the tunneling baseline
when CCD is disabled, the fixed default behavior, warm-started stacks, and
10k-collider raycast selection. Danmuji adds CCD scenarios across dynamic
shape/speed combinations and a generated raycast fuzz harness for bounded
numeric inputs.

The yellow-zone proof surface also expands: route tests cover
static/dynamic/catch-all specificity, Scene3D tests cover 1000-level hierarchy
transform propagation, UI form helpers wire generated help/error IDs into
`aria-describedby`, tabs expose `tablist` semantics, and the docs E2E suite
checks landmarks, named controls, duplicate IDs, and broken ARIA references.
Route also gains Danmuji-authored specificity scenarios plus a generated
escaped-path fuzz harness.

Scene3D now treats scene-level `autoRotate` as opt-in instead of default motion.
Static scenes render once and do not keep an animation-frame loop alive unless
the author sets `autoRotate: true` or the scene has active runtime data,
transitions, particles, spinning nodes, or model animations. The route compiler
also stops injecting motion into the default demo scene, and the route/JS
runtime tests cover omitted-prop static defaults and explicit animation-loop
opt-in.

Scene3D post-processing tone mapping now honors the authored `Tonemap.Mode`
instead of carrying dead API surface: WebGL and WebGPU postfx passes branch for
ACES, Reinhard, and compact filmic modes, with raw IR support for
linear/no-tonemap mode. The stale placeholder comments were removed, and JS
runtime tests assert both backends keep the mode path wired.

Visual regression testing also moved from documentary placeholder to executable
proof. `visual.Assert` now has a test seam for deterministic capture injection,
the update path writes and verifies baselines without requiring Chrome, and the
mismatch path proves diff/current artifact creation. The package-level JS test
script no longer uses Node's `--test-force-exit`; the runtime suite must exit
cleanly on its own.

Canopy structural indexing is now a guarded workflow instead of an ad hoc
repo-root command. `.canopyignore` excludes generated bootstrap bundles,
`node_modules`, build outputs, local binaries, top-level ignored docs/data, and
the `.canopy` cache itself. `make canopy-index` and `make canopy-stats` run
through `scripts/canopy-safe.sh`, which caps `GOMAXPROCS`, sets `GOMEMLIMIT`,
applies a timeout, and keeps a hard VM ceiling so index attempts fail locally
instead of threatening the whole machine.

General framework hygiene tightened around runtime shape and production error
surfaces. The selective JS runtime now derives its shared utility block from
the Scene3D core source and keeps cross-bundle primitives in one small source
file, removing the stale `10a-runtime-utils.js` copy and duplicate generated
helper definitions. `field` now exposes checked constructors, sampling,
operators, quantization, decompression, delta application, and publishing paths
that return errors instead of panicking on malformed shapes or wire payloads.
`game.Assets` and image resolver registration likewise return errors from the
legacy Must helpers, and metadata head rendering has a `HeadChecked` path while
the default `Head` logs validation failures and renders best-effort metadata
instead of crashing. Metadata rendering helpers also moved into
`server/metadata_render.go`, trimming `server/metadata.go` into a more focused
resolution/validation file.

## v0.18.24

Full-stack 3D and game capability release.

This release keeps GoSX anchored as a batteries-included web framework while
making game-grade Scene3D surfaces first-class. The goal is not a separate game
engine bolted onto GoSX; it is one full-stack route/runtime model where server
rendering, islands, compute islands, hubs, engines, Scene3D, physics, and game
simulation compose cleanly.

Compute islands now fill the headless controller tier for 3D/game pages. They
hydrate through the island VM and shared-signal bridge without owning DOM,
which lets route-local orchestration, input normalization, and Scene3D state
derivation live beside ordinary island UI.

The `game` package gains production-facing profiles and asset helpers:
`Web3DProfile`, `FightingProfile`, model/texture/audio/font asset constructors,
batch registration, preload metadata, runtime audio manifests, and JSON sim
state encoding for authoritative tick streams that already produce JSON.

The game-capability gap pass closes the main objections to web-native game
surfaces:

- Low-GC ECS hot paths with `QueryInto`, `EntitiesInto`, reusable `Scratch`,
  and 10k-entity benchmarks that show the reuse path at 0 B/op.
- First-class audio manifests/events plus the browser `__gosx.audio` runtime
  with HTMLAudio fallback and WebAudio buffer playback when available.
- Scene3D ray queries on both the Go scene graph (`Raycast`, `RaycastGraph`)
  and browser runtime API for hitscan/picking workflows.
- Built-in `first-person` and `fly` Scene3D controls with pointer look and
  keyboard movement, alongside the existing orbit controls.
- Per-instance instanced mesh colors and custom numeric attributes through
  typed scene structs, canonical IR, render bundles, runtime normalization,
  and WebGL instanced rendering.
- `gosx size [--json] <dist|build.json>` for cold-start/runtime bundle
  reporting, so bundle weight is part of the release workflow.

Docs now call out full-stack Scene3D architecture, compute-island controller
patterns, audio/runtime assets, reusable ECS query buffers, and runtime size
reporting.

## v0.18.23

Game/runtime foundation release.

GoSX now has a first-class `game` package for interactive simulations, games,
and academic/scientific visualization. It sits above the existing primitives
instead of hiding inside Scene3D: `engine` still owns browser/native surfaces,
`scene` owns Scene3D authoring and IR, `physics` owns rigid bodies, and `hub` +
`sim` own server-authoritative realtime transport.

The runtime adds a bounded fixed-step clock with explicit `Update`,
`FixedUpdate`, `LateUpdate`, and `Render` phases, ECS-style entity/component
storage, typed singleton resources, per-frame input action mapping, stable asset
manifests, and default interactive/scientific capability profiles.

Scene3D integration includes `Runtime.EngineConfig`, `Runtime.Mount`,
`Runtime.SceneIR`, and `game.PhysicsFromScene`, so a runtime can mount as an
ordinary GoSX engine surface and build a `physics.World` from Scene3D-declared
rigid bodies. `Runtime` also implements `sim.Simulation`, and `game.NewRunner`
wires it into the existing hub-backed authoritative tick loop.

This release is the reusable runtime substrate for apps that need deterministic
interaction, simulation, or scientific visualization.

## v0.18.22

Scene3D tier-two parity release.

Scene3D now has conventional discrete `LODGroup` authoring alongside the
existing TurboQuant progressive LOD path. LOD groups lower to distance-threshold
metadata in the IR and the runtime selects the active mesh/model level during
bundle construction.

The material surface now includes first-pass physical extensions:
`clearcoat`, `sheen`, `transmission`, `iridescence`, and `anisotropy`. These
flow through typed Go materials, named material profiles, composable Scene3D
children, CSS variable resolution, WebGL PBR uniforms, and canvas fallback
lighting.

Lighting adds `RectAreaLight` and `LightProbe` records, including composable
`<RectAreaLight>` / `<LightProbe>` lowering. Rect-area lights currently render
as finite point emitters while preserving width/height in the IR for a later
LTC-backed implementation; probes contribute ambient lighting and preserve SH
coefficient slots.

Post-processing adds `scene.DOF`, `<PostFX.DOF>`, runtime normalization, CSS
variable support, and a WebGL depth-texture post pass. Scene3D also gains a
first-pass `Decal` surface that lowers to an alpha-blended projected plane for
texture markers, annotations, and hotspots.

## v0.18.21

Scene3D parity release.

Scene3D now carries a broader three.js-style authoring surface through the Go
API, canonical IR, WebGL runtime, and fallback renderer. New orthographic
cameras cover CAD, editor, schematic, and 2D-in-3D views while preserving the
existing perspective camera contract.

Materials now include `LineBasicMaterial`, `LineDashedMaterial`, and
`CustomMaterial`. Custom materials carry GLSL/WGSL shader hooks and uniforms
through the IR, with WebGL GLSL hooks compiled into the PBR shader path and
fallback behavior when a custom program fails to compile.

Scene helpers now include `AxesHelper`, `GridHelper`, `BoxHelper`,
`BoundingBoxHelper`, `SkeletonHelper`, and a first-pass visual
`TransformControls` gizmo. Line geometry, dashed line metadata, selected mesh
outline styling, and wire overlays flow through the renderer so editor and
debug views have usable primitives.

Post-processing adds an `SSAO` effect, and `scene.Props.Stats` enables an
in-page development overlay with FPS, frame time, draw/material counts, buffer
counts, renderer type, and viewport metrics.

## v0.18.20

GoSX UI and canonical content-source release.

The new `ui` package seeds GoSX UI, a Go-native component library layer built
on ordinary server components. It includes layout primitives, typography,
buttons, cards, badges, form controls, tabs, tables, a default stylesheet, and
registry bindings so the same primitives can be composed directly from Go or
surfaced through file-route component bindings.

The `content` package now uses mdpp as the canonical Markdown++ content-source
layer. Documents keep compatibility frontmatter strings while also exposing
typed `Metadata`, parsed mdpp documents, mdpp diagnostics, and mdpp render
options. Nil document renderers now default to mdpp HTML rendering, so content
collections have a useful renderer without every app wiring one by hand.

GoSX now depends on `github.com/odvcencio/mdpp v0.2.5`, which rolled out the
released parser/renderer API needed by the content layer along with incremental
parser cache work in mdpp itself.

## v0.18.19

Framework parity gap release.

Streaming now has an explicit component-level API with `ctx.Suspense()` and
`DeferredRegistry.Suspense()`. These boundaries reuse the existing concurrent
streaming path, so each component fallback can flush immediately and resolve in
completion order, while the rendered placeholder carries
`data-gosx-stream-boundary="component"` for tooling and diagnostics.

Image ergonomics now include responsive auto-width generation and priority
markup. `server.Image` accepts `Responsive` to build a deterministic `srcset`
ladder from the target width and default `sizes="100vw"`, while `Priority`
maps to eager loading and high fetch priority unless callers override those
attributes. `server.Font` adds a FOUT-resistant font helper that emits preload
metadata and an `@font-face` block with `font-display: optional` by default.

Edge and i18n routing now have first-class server APIs. `app.UseEdge` records
edge-capable middleware descriptors while still installing the middleware on the
origin path, and `server.IsEdgeRequest` recognizes requests proxied by the GoSX
edge worker. `app.UseI18n` adds locale-prefix routing, `RequestLocale`, and
`LocalePath` helpers that compose with existing server and file routes.

Content collections and component libraries now have small core surfaces.
`content.Load` discovers `.md`, `.mdx`, and `.mdpp` files, parses simple
frontmatter, indexes slugs, and exposes a renderer hook so applications can
wire mdpp without making Markdown++ a core dependency. The new `components`
package provides a registry for reusable server components, namespaced library
imports, metadata, and file-route binding adapters.

## v0.18.18

Runtime gap closure release.

CRDT sync now publishes a Bloom filter of local change hashes in each sync
message and records the peer filter in sync state. Outbound sync uses that
filter to avoid resending changes the peer probably already has, while the
wired `Need` path still wins on false positives and missing dependencies.
Remote changes whose dependencies are absent are held back and requested
instead of being applied out of order.

Island components now accept `<Link>` and `<Image>` inside reactive island
subtrees by lowering them to ordinary `a` and `img` elements. The remaining
blocked island built-ins are still the ones that need document-head, worker, or
engine/runtime integration rather than simple DOM lowering.

Scene3D material and particle systems now have real extension surfaces instead
of sealed kind switches. Browser Scene3D exposes
`registerSceneMaterialProfile`, `listSceneMaterialProfiles`,
`registerSceneParticleForceKind`, and `registerSceneParticleForce` on
`window.__gosx_scene3d_api`; registered material profiles participate in
normalization, render-pass defaults, cache keys, and shader data. Particle force
aliases map custom names onto existing GPU shader forces, while custom force
handlers run in the CPU fallback path so they do not pretend to inject WGSL.

The shared Go engine VM mirrors the material profile seam with
`enginevm.RegisterMaterialProfile`, and the native GPU bundle path can alias
particle force names with `bundle.RegisterParticleForceKind`. Runtime docs also
now point Markdown++ rendering at the separate `mdpp` sibling module instead of
describing it as a bundled core package.

## v0.18.17

Runtime gap hardening release.

The client runtime bootstrap decision is now centralized behind one
capability-style runtime plan. Page head generation, summary reporting,
selective feature chunk selection, shared runtime loading, wasm_exec loading,
and patch loading all read from that plan instead of repeating overlapping
island/engine/hub heuristics.

Island programs now support reactive conditional children for `<If>`,
`<Show>`, and `<When>`. Those components lower to a new VM conditional node, so
conditioned island children can appear and disappear during hydration instead
of being blocked at validation time.

CRDT sync now wires the `Need` protocol field into the state machine. Peers
that receive a head without the referenced change now advertise the missing
hash, and the other side resends a requested change even if it was previously
marked known or sent.

The dev server now prefers `fsnotify` for source watching, with a short debounce
and the previous snapshot poller retained as a fallback. It also watches new
directories recursively and ignores generated, vendor, and temporary trees.

## v0.18.16

Desktop service binding release.

GoSX desktop apps can now bind app-owned Go services directly onto the typed
desktop bridge with `App.Bind("name", service)`. Exported methods with common
shapes such as `func(Payload) (Result, error)` and
`func(context.Context, Payload) error` are reflected into bridge methods under
`gosx.desktop.service.<name>.<method>`, with JSON payload decoding, error
propagation, stable service metadata, and `App.Unbind` for lifecycle cleanup.

The desktop bootstrap now exposes `window.gosxDesktop.service("name")` as a
cached JS proxy, so trusted packaged content can call
`await gosxDesktop.service("prefs").load({ ... })` without hand-writing bridge
method strings. `window.gosxDesktop.services.call()` and `.list()` remain
available for dynamic callers and diagnostics.

This is the deeper desktop-app layer after v0.18.15: built-in native shell APIs
cover the Electron-style host affordances, while service bindings cover the
Wails-style app backend surface without introducing a JavaScript build step or
giving remote content ambient native access by default.

## v0.18.15

Windows desktop app surface release.

`desktop.New` now installs the typed WebView2 bootstrap bridge by default, so
page code can rely on `window.gosxDesktop` from the first navigation without the
CLI manually injecting it. Trusted desktop content can opt into
`desktop.Options.NativeBridge` and get Electron-style helpers for app info,
window controls, dialogs, clipboard, external URLs, and notifications through
`window.gosxDesktop.app/window/dialog/clipboard/shell/notification`.

`gosx desktop --bundle <dir>` now serves a built offline/static bundle through
`app://gosx/*`, prefers `dist/offline` when an offline manifest is present, and
enables the native bridge by default for that packaged-app path. Direct URL and
inline HTML modes keep native bridge access off unless `--native-bridge` is set.

The public `desktop.App` API now exposes the native methods already implemented
by the Windows backend: window minimize/maximize/restore/focus/title/size/fullscreen,
dialogs, clipboard, external URL opening, and custom protocol serving. README
desktop wording was corrected to mark extra-window construction as an exposed
API shape with the Windows backend still returning `desktop.ErrUnsupported`
until multi-window WebView2 environment sharing lands.

## v0.18.14

gotreesitter v0.15.3 dependency release.

GoSX now builds against gotreesitter v0.15.3, pulling in the parser-layer fixes
released for the JS bundle/bootstrap search path and the broader Canopy
analysis workflow. That includes JavaScript/TypeScript full-parse merge survivor
capping, markdown retry/node-budget tuning, and external scanner adaptation that
tolerates source/target external-symbol count drift.

## v0.18.13

Scene3D HTML overlay and canvas fallback release.

Scene3D now accepts first-class HTML scene overlays through `scene.html`,
`scene.htmlOverlays`, and composable `<Html>` / `<HTML>` children. These overlays
are not text labels: the runtime carries rich markup as its own scene collection,
projects it through the camera, preserves authored classes, supports pointer
event opt-in, model-relative transforms, occlusion state, live transitions, and
renders the DOM overlay alongside the canvas/WebGL scene.

The Canvas2D fallback now batches line strokes by color and width instead of
stroking every segment independently. Wireframe-heavy and primitive fallback
scenes keep the same visual output with fewer Canvas2D calls per frame.

Engine manifests also picked up required-capability gates. Engines can declare
hard requirements such as `webgl`; unsupported mounts now publish capability
state and render an explicit fallback instead of invoking factories that cannot
run in the current browser. Canopy indexing now ignores generated bootstrap
bundles and maps so source searches stay focused on `bootstrap-src`.

## v0.18.12

Runtime bootstrap parser-blocking fix.

GoSX now emits managed `wasm_exec`, patch, and bootstrap runtime scripts with
`defer` when they are placed in the document head. The scripts still execute in
document order, so the runtime dependency chain is preserved, but server-rendered
HTML can continue parsing before the shared runtime bundle downloads. This keeps
engine-heavy pages interactive on slow networks instead of hiding SSR controls
behind a parser-blocking bootstrap request.

## v0.18.11

Scene3D required-renderer contract release.

Scene3D surfaces can now set `requireWebGL` to stay on the WebGL path instead
of falling back to canvas rendering. Required scenes publish
`data-gosx-scene3d-require-webgl`, force the WebGL renderer preference, remove
canvas fallback candidates, and render an explicit unsupported-browser status
message when no WebGL renderer can be acquired. Context-loss fallback attempts
now emit `renderer-fallback-disabled` for required scenes instead of silently
swapping to canvas.

The default Scene3D behavior remains unchanged for non-required scenes, so
software-renderer and constrained-browser canvas selection still works unless a
route explicitly opts into the required WebGL contract.

## v0.18.10

Scene3D runtime polish release.

Scene3D now detects software WebGL backends such as SwiftShader, llvmpipe, and
other software renderers during capability profiling and prefers the existing
canvas fallback in those environments. This keeps real GPU browsers on the
WebGL/PBR path while preventing headless and constrained software-rendered
contexts from dragging scene-heavy pages below their frame-budget gates.

The native Scene3D runtime also picked up a bundle of model and renderer
polish: object-level material overrides now carry roughness and metalness,
model lifecycle metadata flows through to the runtime, skinned model bounds and
root-node transforms are tracked explicitly, skinned draws upload a single
batched joint-matrix uniform block plus a per-object model matrix, and the
post-FX path clears stale texture bindings before hopping between offscreen
framebuffers. The split Scene3D feature bundles and tests were regenerated in
lockstep.

The managed runtime now has a programmatic `submitAction()` path for synthesized
managed form posts, feature-chunk loading can resolve hashed runtime preload
URLs from the document head, and hub sockets now tolerate Blob-backed text
frames while ignoring raw binary payloads they cannot decode.

The editor also gained lightweight YAML-style front-matter parsing at
construction time. `editor.New()` can now lift common metadata fields such as
title, slug, excerpt, tags, cover image, schedule state, and extra fields out
of a leading `---` block without overriding explicit option values.

## v0.18.9

Scene3D scroll camera responsiveness patch.

Animated Scene3D surfaces now treat real scroll and visual-viewport input as
immediate camera input even when the scene already has an active animation loop.
Scroll handlers mark a short active-input window, schedule an explicit scroll
render, and snap the scroll-camera interpolation to the target during that
window instead of easing at the idle 8% rate. This removes the draggy lag on
fixed animated backgrounds while preserving the smoother catch-up path for
non-interactive camera changes.

## v0.18.8

Static export runtime payload pruning.

`gosx export` and production static builds now copy only the GoSX runtime
assets referenced by prerendered HTML and document contracts. Zero-runtime
routes no longer carry `dist/static/gosx`, WASM, bootstrap, feature chunks, HLS,
or patch assets just because the framework can serve them.

The static prerender manifest now keeps a non-public referenced-asset list while
rendering routes, and the staging path uses that list to copy exact compat
assets such as `/gosx/bootstrap-runtime.js` and exact hashed assets such as
`/gosx/assets/runtime/bootstrap-runtime.<hash>.js`. This tightens the "load what
you use" contract for exported sites and prevents static deployments from
shipping dead runtime payload alongside fully static pages.

## v0.18.7

Scene3D perf budget sampling patch.

`gosx perf` now waits for declared Scene3D surfaces to produce the requested
frame sample before collecting page metrics. This keeps Scene3D budget checks
from failing as "metric not found" when the generic GoSX ready mark fires
before split Scene3D runtime chunks, GLB model loads, or renderer warmup have
finished.

## v0.18.6

Performance budgets and route capability manifests.

`gosx perf` can now enforce a JSON budget during profiling via
`--budget perf-budget.json`, with `--budget-profile` for applying one profile
across all measured URLs. The existing saved-report flow remains available as
`gosx perf budget report.json budget.json`, and `make perf-budget` wraps the
same gate for CI or local release checks.

Budget assertions now cover vitals, lifecycle timing, long tasks, TBT, network
bytes, island hydration, heap, hub bytes, JS coverage totals, and Scene3D frame
percentiles. Coverage reports now distinguish "coverage captured and no
external scripts shipped" from "coverage was not captured", so true zero-JS
routes can assert `js_total_kb == 0`.

Production static exports now write per-route capability metadata into
`dist/export.json`, recording whether each rendered route actually shipped
navigation, bootstrap, WASM, islands, engines, hubs, Scene3D, managed video, or
motion. New `gosx init` apps include starter `perf-budget.json` files, and the
repository includes `perf/budgets/default.json` as a ready-to-use budget gate.

## v0.18.5

Scene3D WebGL point-buffer cache patch.

The WebGL renderer now keeps static point VBOs in renderer-scoped slots keyed
by stable Scene3D point id and attribute slot. Scene preparation can hand the
renderer fresh point wrapper objects while preserving the same GLB-backed source
buffers; those wrapper objects no longer force a fresh `gl.bufferData` upload on
every animated frame.

Static point cleanup now runs once after both declarative point layers and
compute-particle point layers are drawn. The previous per-pass cleanup meant an
empty compute-particle pass could immediately release the static point VBOs that
the declarative point pass had just used, causing particle-heavy WebGL scenes to
re-upload all point buffers every frame. Live palette/color updates still
replace the stale color buffer once when the source changes.

## v0.18.4

Scene3D restore and backend selection patch.

WebGL context restores now rebuild Scene3D through the normal renderer selector
instead of directly instantiating the legacy WebGL renderer. This keeps
WebGL2/PBR features such as GLB point layers, point shaders, and model-backed
scene metadata active after a context loss or browser refresh recovery.

Selective Scene3D bootstrap now preloads the split WebGPU backend when WebGPU is
available, so capable browsers can choose that backend before the first renderer
is created while still falling through to WebGL/canvas when unsupported.

## v0.18.3

Scene3D GLB URL compatibility patch.

The split glTF/GLB runtime now classifies model URLs by pathname before
choosing the binary GLB parser, matching the main Scene3D model loader. This
keeps cache-busted GLB URLs such as `/scene.glb?bucket=...` on the binary path
instead of falling back to JSON parsing.

## v0.18.2

Scene3D composable model convenience release.

Composable Scene3D markup now lowers `<Model>` children into `scene.models`,
matching the typed `scene.Model{}` API and the existing model runtime. Child
model records merge with prop-spread scene models the same way meshes, points,
lights, materials, and post effects already do.

Sidecar `@scene3d` styles can now target `Model` records, so generated and
hand-authored model nodes can share the compiler-owned Scene3D styling path.

## v0.18.1

Scene3D GLB point-cloud release.

The GLB loader now extracts glTF `POINTS`, `LINES`, `LINE_LOOP`, and
`LINE_STRIP` primitives instead of skipping every non-triangle mesh primitive.
Point primitives hydrate into native Scene3D point layers with typed position,
size, and color buffers; line primitives hydrate into Scene3D `lines` objects.
`COLOR_0` normalized accessors are decoded into RGBA float buffers, and
point-size attributes such as `_POINT_SIZE` can carry per-point sizing.

Model assets can now include `points` alongside objects, labels, sprites, and
lights, so a `.glb` file can serve binary point-cloud data without inflating
the initial JSON scene manifest. `extras.gosx` / `extras.scene3d` metadata on
nodes, meshes, or primitives can carry Scene3D IDs, point style, blend mode,
live event names, transition metadata, and related render settings.

The WebGL and WebGPU point paths now preserve typed arrays when normalizing
point entries, avoiding the old JSON-array-only path and its extra copy before
GPU upload. Runtime coverage now asserts GLB point/line extraction and model
hydration for GLB-backed point layers.

## v0.18.0

R/D series closeout: first-party WebGPU bundle rendering reaches R5 feature
parity, and the Windows desktop host reaches the D release gate.

### Render R1-R5

The new `render/bundle` pipeline is now the first-party WebGPU Scene3D backend
instead of a spike path. It covers lit and skinned meshes, instancing, CSM
shadow passes, material textures, block-compressed KTX2 upload paths, cubemap
IBL, compute particles, picking, bloom/tonemapping, FXAA 3.11, HDR intermediate
format selection, HDR10 presentation encoding when the surface supports it, and
device capability gating across `jsgpu`, `headless`, and stub backends.

The content pipeline gained KTX2 geometry metadata for layers/faces/depth,
cube-view texture registration, compressed-format support hooks, and cubemap
environment sampling in the lit shader. The post-FX path now splits HDR compose
from the final anti-aliasing pass, chooses RGB9E5/RGBA16F/RGB10A2-style formats
by device capability and memory budget, and preserves the headless test surface
for server-side validation.

Headless rendering is no longer limited to the early unlit path. The CPU
backend now covers deterministic lit shading approximation, depth-only shadow
passes, material texture sampling, compute-particle update/render, and a
scene3d-bench-style deterministic frame test. New examples exercise skinned
rendering and cubemap IBL in `examples/skinned-glb-spike` and
`examples/cubemap-ibl-spike`.

### Windows Desktop D Series

The Windows desktop host now has a real app surface around WebView2:
`gosx desktop dev` hot-reloads through the dev proxy, F12/devtools are gated by
CLI/runtime options, and the bridge uses typed request/response envelopes with
limits, errors, and streaming response support.

Shell and lifecycle integration landed for single-instance locking,
second-instance argument forwarding, deep-link registration, file associations,
per-user registry writes, lifecycle callbacks, `App.NewWindow`, and
`OnWindowCreated` / suspend / resume hooks. Native UI support now includes tray
icons, tray/context/menu-bar menus, shell notifications, file-drop callbacks,
per-monitor-v2 DPI awareness, AppUserModelID setup, and a minimal accessibility
surface. `gosx desktop --native-smoke` and `test/desktop/run.sh phase-5` cover
the manual Windows acceptance path.

Runtime resilience and release tooling now include `gosx build --offline`, a
versioned offline asset manifest, `CrashReporterOptions` for Go panic capture
plus Windows minidumps and optional user-consented upload, MSIX manifest/package
staging through `gosx build --msix`, signtool integration through `--sign`, and
AppInstaller feed generation through `--appinstaller`. The desktop API exposes
`App.UpdateCheck()` and `App.UpdateApply()` for AppInstaller-based updates.

### Release Gate

Linux and cross-compile validation passes across the renderer, desktop, CLI,
and examples. The remaining gate before cutting the public `v0.18.0` tag is the
manual Windows host smoke: install the MSIX, sign it with the real certificate,
publish a second AppInstaller package, and verify the update flow.

## v0.18.0-alpha.28

Scene3D no longer voluntarily loses WebGL contexts when a scene is hidden or offscreen.

The idle context release path was too aggressive for marketing/landing pages. It called `WEBGL_lose_context` after 30 seconds outside the renderable lifecycle, then tried to use the existing canvas as a 2D fallback while waiting for restore. Browsers generally do not allow switching an existing WebGL canvas to 2D, so production could report `webgl-context-lost-no-fallback` and leave the visual background black until the browser restored the context.

Hidden/offscreen Scene3D mounts now pause scheduled rendering without forcing context loss. Browser-driven `webglcontextlost`/`webglcontextrestored` handling remains in place for real GPU resets.

## v0.18.0-alpha.27

Scene3D voluntary WebGL restore fix.

`scheduleIdleContextRelease` now keeps the original `WEBGL_lose_context` extension object before calling `loseContext()` and `restoreVoluntarilyLostContext` uses that cached extension for `restoreContext()`. Chrome and Safari can refuse to reacquire `WEBGL_lose_context` from an already-lost canvas, which made prod report `webgl-voluntary-restore-requested requested=false`, left the renderer stubbed as `lost`, and forced the restore watchdog into `swapped=false`. Firefox tolerated the old reacquire path, which is why the failure skewed toward non-Firefox browsers.

## v0.18.0-alpha.26

Managed form submitter action fix.

GoSX managed form submissions now only honor `formaction`, `formmethod`, and `formtarget` when the submitter actually declares those attributes. Chromium exposes `button.formAction` as the current page URL even when no `formaction` override is present, which made managed POST forms submit to `/` instead of the form's own `action`. The navigation runtime now preserves native form semantics across browsers while still supporting explicit submitter overrides.

## v0.18.0-alpha.25

Scene3D live point-palette buffer fix.

Live Scene3D updates now apply large point buffer fields (`count`, `positions`, `sizes`, `colors`) immediately before building update-transition deltas. This keeps sparse palette-buffer swaps from being cloned into every transition frame while still allowing scalar fields such as opacity to tween normally. The patch also invalidates the paired cached GPU buffers through the existing transition-patch path so the next render uploads the new per-vertex colors.

Scene3D CSS transition diagnostics are now opt-in behind `window.__gosx_scene3d_css_debug === true`. The alpha.14 diagnostic logs were still emitted on production CSS resolves and could flood Chrome/Edge during live palette debugging.

## v0.18.0-alpha.24

Scene3D live palette/material swap fix.

`scenePlannerHashMaterial` in `15b-scene-planner.js` short-circuited to `key`-only when a material had a stable `key`, excluding `color`, `opacity`, `emissive`, `roughness`, `metalness`, `texture`, and `blendMode` from the hash. Downstream, `scenePreparedSignature` consumed that hash to detect whether the prepared scene could be reused, so CSS-var-resolved color rewrites on keyed materials (m31labs's `Material name="stars" color="var(--galaxy-star-color)"` pattern that drives the hourly/half-hourly palette shift) produced a new IR with new colors — but the signature matched the previous frame, `lastPrepared.passes` was reused with the previous bucket's baked colors, and the canvas never repainted. The mutation observer, CSS revision bump, fresh CSS resolve, and `scheduleRender` all fired correctly; the invalidation died at the signature check.

`scenePlannerHashMaterial` now hashes identity (`key`) AND resolved appearance (`color`, `opacity`, `emissive`, etc.) together, so palette-swap cache invalidation propagates through the prepared-scene signature into the pass list, forcing a fresh upload on the next frame.

## v0.18.0-alpha.23

Scene3D voluntary-restore watchdog.

Prod telemetry on Chrome caught a second restore-path failure mode distinct from the one alpha.22 fixed. After `scheduleIdleContextRelease` calls `ext.loseContext()` on a scene that has been off-viewport or backgrounded for 30 s, the canvas emits `webgl-context-lost` with `voluntary: true`. `restoreVoluntarilyLostContext` is supposed to pair with it by calling `ext.restoreContext()` on the next visibility/viewport transition, but Chrome does not always fire the matching `webglcontextrestored` event — the restore request is silently dropped and the stub renderer stays installed, leaving a permanently black canvas.

`restoreVoluntarilyLostContext` now arms a 2000 ms watchdog after calling `ext.restoreContext()`. If `webglcontextrestored` lands naturally, the watchdog is cancelled. If it doesn't, the watchdog force-invokes `restoreSceneWebGLRenderer` directly, bypassing the missing browser event and recovering the scene. Three new telemetry events track the lifecycle: `webgl-voluntary-restore-requested`, `webgl-voluntary-restore-watchdog`, `webgl-voluntary-restore-forced` (info or error depending on whether the forced swap succeeded).

`webgl-context-restored` now also reports `watchdogPending` so the server log can distinguish "browser fired on its own" from "watchdog was about to force-restore when the browser finally fired".

## v0.18.0-alpha.22

Scene3D WebGL context-restore root-cause fix.

Root cause isolated via the alpha.21 telemetry probe: after `webglcontextlost` the mount still held the live WebGL renderer, and any `scheduleRender` already queued before the loss fired a rAF callback that called `renderer.render(...)` on that stale renderer. As soon as the browser restored the context (same `gl` object, but all resources invalidated), every `gl.useProgram`, `gl.bindFramebuffer`, and `gl.drawElements` on those cached handles raised `GL_INVALID_OPERATION` (1282), the PBR/post-fx chain produced a silently blank frame, and the canvas stayed black even though `data-gosx-scene3d-renderer="webgl"` and `isContextLost` agreed everything was fine.

`onWebGLContextLost` now disposes the live renderer immediately and substitutes a no-op `sceneRendererLostStub` (`kind: "lost"`, `render()`/`dispose()` both empty) until `restoreSceneWebGLRenderer` installs a fresh renderer. Queued render callbacks between the two events land on the stub and harmlessly no-op, so no cached GL handles are touched across the loss/restore boundary. Local repro against Chrome + `WEBGL_lose_context.loseContext()` + `restoreContext()` now reports `glError: 0` post-restore (was 1282 in alpha.21).

The `render-canvas-blank` probe itself also switched from `gl.readPixels` to `canvas.toDataURL("image/png")` length check: on `preserveDrawingBuffer: false` contexts (the gosx default), `readPixels` sees zeros after the browser's composite clear even when the drawing buffer held real content — a false positive. `toDataURL` forces a sync snapshot from the pre-clear buffer. A uniform black 800x461 PNG compresses to ~400-900 bytes; any real scene lands at 8-30 KB, so a 1800-byte floor is used as the blank threshold.

## v0.18.0-alpha.21

Scene3D restore-path diagnostics.

The `render-empty` detector was missing the modern PBR drawing path: a bundle with `meshObjects` or `instancedMeshes` but no legacy `vertexCount`/`worldVertexCount`/`surfaces` fell through the early-return and produced a false-positive `render-empty` (or, conversely, stayed silent when the modern path silently produced a black canvas). The detector now counts `bundle.meshObjects.length` and `bundle.instancedMeshes.length` as real geometry.

When the bundle has geometry but the renderer may still be producing a blank canvas (framebuffer binding lost across a WebGL context-restore, stale PBR shadow attachments, etc.), gosx now schedules a one-frame-later `gl.readPixels` probe of a 32×32 center region. If every sampled pixel is `(0,0,0,0)` and `sceneState` still has drawable geometry, a new `render-canvas-blank` event fires with `lastSwapReason`, `rendererKind`, `glError`, and bundle inventory counts. The probe is opt-in via `window.__gosx_telemetry_config.probeCanvasBlank = true` so production pages do not readback every frame on every swap.

`restoreSceneWebGLRenderer` also emits `renderer-warmup` after `renderLatestSceneBundle`. The event carries the bundle inventory the fresh renderer just had to process — mesh/instance/point/light/label/sprite/surface counts plus `bundleHasPostFX` — so a silent post-restore blank frame can be narrowed to a specific resource class in the server slog.

## v0.18.0-alpha.20

Scene3D WebGL context-restore fix.

On `webglcontextrestored`, the restore path now renders `latestBundle` synchronously against the freshly created renderer before returning — forcing the new GL context's vertex/color/material buffers to populate on the same tick. Previously, `restoreSceneWebGLRenderer` only queued a deferred `scheduleRender`, so the new renderer's `passBuffers` stayed empty until the next animation frame actually fired. On pages where the animation loop was gated (tab hidden, off-viewport, or reduced-motion), the scene stayed black despite the mount reporting `data-gosx-scene3d-renderer="webgl"` and `isContextLost: false`. The test at `client/js/runtime.test.js` now forces a new `FakeWebGLContext` on restore and asserts `bufferData` + `drawArrays` land on the new GL object.

## v0.18.0-alpha.19

Scene3D rendering and physics integration release.

The WebGL2 PBR renderer now supports environment-map lighting inputs, Radiance `.hdr` parsing in a dedicated helper, CSM depth passes for directional shadows, texel-snapped cascade projections, and PCSS-style soft shadow sampling from `shadowSoftness`. Shadow maps, cascades, and environment maps now share a single texture-unit allocation path, so four-cascade CSM no longer collides with IBL sampler units. Shared budget helpers also downscale IBL/shadow resources together under the 26 MB default target and expose a half-float/LDR fallback decision for mobile GPUs.

The physics foundation now carries typed Scene3D physics declarations into canonical IR and then into `physics.WorldSpec`. Rigid bodies, colliders, static colliders, and distance constraints can be lowered into a runnable `physics.World`, while the existing `sim.Runner` path handles authoritative ticks and primitive input commands (`impulse`, `force`, `torque`) by body ID or index. Worlds also expose deterministic body/collider removal and closest-hit raycasts for sphere, plane, and oriented-box colliders.

Skinned GLB loading and playback plumbing is connected through the runtime: joint/weight attributes are extracted, skins remain in bind space, animation mixers update model instances, and joint matrices are uploaded through the skinned PBR shader path. Runtime coverage now asserts the WebGL2 skinned program uploads `u_hasSkin`, `u_jointMatrices[]`, `a_joints`, and `a_weights`.

The built-in video engine now owns the managed `<video>` element, shared `$video.*` signals, HLS.js runtime asset loading, source swaps, subtitle track normalization, and server-rendered fallback upgrades while still enforcing the one-video-per-page v1 constraint.

A new client-event telemetry pipeline ships bootstrap-side `window.__gosx_emit(level, category, message, fields)` plus automatic capture of uncaught errors and unhandled rejections. Events are batched, flushed every 2 s (or via `navigator.sendBeacon` on `visibilitychange=hidden`), and POSTed to `/_gosx/client-events` where a new server-side handler logs each event through a package-level `slog.Logger`. The handler enforces a 64 KB body cap, per-remote-addr rate limit, and a `GOSX_TELEMETRY=off` kill switch. Scene3D now emits structured events for `webgl-context-lost`, `webgl-context-restored` (with `swapped`), `renderer-swap`, and a new `render-empty` diagnostic that fires when a renderer swap produces an empty bundle despite the scene having geometry — the exact signature of a silent WebGL-restore regression.

## v0.18.0-alpha.18

GSX grammar and server app mounting release.

GSX text parsing now handles text that begins immediately after a child closing tag, such as `<p>a<span>b</span>c</p>`, by moving the `jsx_text` CST token onto the GoSX external scanner. The scanner now treats literal `>` and `}` as valid GSX text, so inputs such as `<p>a > b</p>` and `<p>Result: }</p>` lower into full IR text instead of silently truncating at the punctuation. Scanner external symbol lookups now use named constants tied to the grammar external order rather than raw indexes.

Server apps now expose `MountApp(prefix, child)` for composing child GoSX apps under a parent path. Non-root mounts strip the parent prefix before delegating, root mounts preserve the leading slash, and the child handler is built lazily so routes registered on the child after `MountApp` but before the first request are included.

## v0.18.0-alpha.17

Scene3D transition timing cache release.

CSS-driven Scene3D transitions now cache resolved transition timing on the mount element. The planner no longer has to carry the same timing-resolution fields through every scene planner record, while mount updates retain the resolved duration and easing needed for CSS variable animations.

## v0.18.0-alpha.16

Scene3D transition and capability release.

CSS-driven Scene3D updates now have a scene-wide default transition timing fallback. When a record does not declare its own transition, the planner searches material transitions first and then environment transition settings, caches the resolved timing on planner state, and uses that duration/easing for CSS variable animations.

Typed `scene.Props` graphs that include `ComputeParticles` now declare the `webgpu` engine capability automatically. File-route spread lookup also honors `GoSXSpreadProps()` for reserved transport fields such as `capabilities`, so `<Scene3D {...data.scene}>` uses the same computed capability contract as its serialized scene props. This fixes the docs homepage server-render failure where compute particles were validated against only the default `canvas webgl animation` capability set.

## v0.18.0-alpha.15

Scene3D material transition fallback release.

The CSS planner can now resolve transition timing from material records when an animated object, points layer, or instanced mesh does not carry its own transition metadata. Records can refer to materials by index or name, and the planner uses the material transition as the fallback timing source for CSS-backed scene updates.

Transition diagnostics now include fresh resolve logs with the CSS revision and previous-cache state, making it easier to trace whether a scene update came from a cached CSS bundle or a new resolution pass.

## v0.18.0-alpha.14

Scene3D transition diagnostics and CI format release.

Scene3D CSS variable transition debugging now emits planner diagnostics through `console.log`, making the messages visible in the browser and CI log paths that suppress `console.debug`. The transition logs were added around CSS bundle resolution to expose revision and cache behavior while chasing material-driven animation updates.

The repository formatter output was also backfilled across tracked generated Go and GSX files, unblocking the GitHub Actions format gate before the later Scene3D E2E fixes landed.

## v0.18.0-alpha.13

Editor release for Slack-style emoji shortcodes and picker suggestions.

The editor helper bar now includes an `emoji` command that inserts Markdown++ shortcode text instead of raw emoji, keeping authored content portable across renderers and storage backends. The hidden editor textarea opts into the shared emoji autocomplete runtime, so typing `:` plus a shortcode character opens a scrollable suggestion table.

Markdown rendering and the `/_gosx/emoji-codes.json` lookup now share a small compatibility alias layer for Slack-ish names such as `:simple_smile:`, `:slight_smile:`, `:thumbs_up:`, and `:red_heart:` while preserving the generated GitHub gemoji plus Unicode Emoji table as the canonical source.

## v0.18.0-alpha.12

Build and Scene3D runtime release for faster TinyGo output and CSS variable transitions.

`gosx build` now compiles the shared WASM runtime and islands-only WASM runtime concurrently when TinyGo is available. The build path factors the repeated compile flow through a shared helper and collects goroutine results before processing errors, cutting wall-clock time for the two TinyGo runtime artifacts.

Scene3D CSS-backed properties can now transition smoothly when CSS variables change. The browser planner tracks prior resolved values, parses transition timing from scene records, interpolates active numeric/color updates with easing, and keeps the scene dynamic while transitions are in flight so author-driven CSS state changes animate instead of jumping.

## v0.18.0-alpha.11

Patch release for Scene3D graph lowering and route panic diagnostics.

The Scene3D graph lowerer now initializes its anchors map before use, fixing a runtime panic path during graph construction. Route panic recovery also prints stack traces, making server-side render failures and panics easier to diagnose from process output.

## v0.18.0-alpha.10

Diagnostics release for server render failures and panics.

File page render errors now log with file path context, route handler panics log the route pattern and panic details, and page render recovery includes the request path. This keeps debugger and terminal output useful when a route fails before the response can carry enough context.

## v0.18.0-alpha.9

Scene3D compiler release for control-flow inside composable scene markup.

The route compiler now supports `<Each>`, `<For>`, `<If>`, `<Show>`, and `<When>` inside `<Scene3D>` composable children. Scene3D child lowering was split into smaller helpers for child-list traversal, loop expansion, conditional recursion, and composable node processing, so typed scene markup can use normal GSX control-flow constructs.

## v0.18.0-alpha.8

Scene authoring release for typed mesh spread props.

`scene.Mesh` now exposes `SpreadProps`, allowing typed mesh values to serialize directly into component attribute maps. This enables `<Each>` loops over typed mesh data in GSX templates without forcing a scene IR round trip before composable element rendering.

## v0.18.0-alpha.7

Hub and Scene3D resource-management release.

The hub now has a per-topic latch API for join replay. Servers can latch the latest topic payload, new subscribers receive the current value without waiting for the next publish, and replay is non-blocking with tests for overwrite behavior, topic isolation, and empty-topic no-op handling.

Scene3D now releases idle WebGL contexts after 30 seconds of inactivity. The runtime schedules context loss when a scene cannot render, restores rendering when activity resumes, clears timers on disposal, and marks the viewport dirty after restoration so the next frame redraws correctly.

## v0.18.0-alpha.6

Patch release for Scene3D CSS invalidation and Firefox/Chromium scroll stability.

Runtime style and attribute writes now skip no-op updates before touching the DOM. Scene3D also ignores environment changes that only alter visual viewport offsets, and its CSS observer filters GoSX-owned `--gosx-*` style churn while still reacting to author CSS variables such as `--galaxy-core-inner`.

This keeps CSS-driven Scene3D live transitions intact without letting root environment updates wake the planner during every scroll frame. On the m31labs.dev galaxy, Firefox now stays at the page scroll floor while the animated WebGL scene continues rendering normally.

## v0.18.0-alpha.5

Patch release for Firefox Scene3D scroll performance.

Scroll-driven Scene3D cameras now cache scroll position and scroll range from scroll/viewport invalidation handlers instead of reading scroll geometry inside every animated render frame. This removes a Firefox layout hot path that could surface as script-timeout warnings during sustained scrolling on particle-heavy scenes.

## v0.18.0-alpha.4

Patch release for Scene3D renderer state reporting.

The WebGL2 PBR renderer now reports `kind: "webgl"` like the legacy WebGL renderer. This keeps `data-gosx-scene3d-renderer` accurate on real PBR mounts and lets environment/capability recovery logic classify the active renderer correctly.

## v0.18.0-alpha.3

Patch release for Scene3D CSS performance and point-layer memory stability.

The planner now caches resolved Scene3D CSS values behind a mount/root CSS revision, so animated scenes do not call `getComputedStyle()` every frame when no CSS state changed. CSS transition windows still re-resolve at frame cadence while a real transition is active, preserving CSS-driven scene fades without keeping the resolver hot forever.

Point layers that inherit named `<Material>` values now reuse the material-applied point record while the source arrays and material values are unchanged. The cached CSS path also reuses resolved point records. This prevents WebGL from rebuilding large `_cachedPos` / `_cachedColors` typed arrays every frame on particle-heavy scenes such as the m31labs.dev galaxy.

The WebGPU availability probe now avoids a redundant `requestDevice returned null` warning when `requestAdapter()` already reported no adapter. Edge/Firefox fallback still lands on WebGL as before.

## v0.18.0-alpha.2

Patch release for Scene3D CSS-backed point materials.

Named `<Material>` records can now style `<Points>` layers without accidentally replacing point-specific rendering defaults. The `v0.18.0-alpha.1` material normalizer always assigned mesh-style defaults such as `blendMode`, then the point resolver applied those defaults back to particle layers. Point-heavy scenes that depended on additive blending, such as the m31labs.dev galaxy, could lose their glow/spark particle effect.

The point material resolver now only overrides `color`, `opacity`, `blendMode`, and `depthWrite` when the material explicitly specified those fields. Existing point-layer values remain intact otherwise. The regression test covers a CSS-var material applied to an additive point layer.

## v0.18.0-alpha.1

Scene3D now has a compiler-first authoring path and a shared render planner that both WebGL and WebGPU consume.

### Scene3D composable authoring and IR validation

`<Scene3D>` accepts composable children such as `<Camera>`, `<Environment>`, `<Material>`, `<Mesh>`, `<Points>`, light components, and `PostFX.*` components. The route compiler lowers them into the same runtime scene shape as prop-based scenes, so existing `<Scene3D {...props}>` users and new composable markup share one backend contract.

The Go and browser-side validators now agree on the SceneIR schema: node kind/payload pairing, material-index edge cases, non-negative counts, render-bundle discrimination, and capability gates are covered. Compiler lowering now fails loudly when a scene requests capabilities the target engine does not provide.

### CSS-stylable 3D scene state

Scene3D can resolve CSS custom properties in material, point, light, environment, and post-FX fields. Authors can write values like `color="var(--galaxy-core-inner)"`, `roughness="var(--scene-core-roughness, 0.4)"`, or `fogDensity="var(--galaxy-fog-density)"`; the planner batches computed-style reads, applies the resolved values to a cloned IR, and hands normal data to the renderers.

The runtime also emits scene-node sentinels for selector-driven styling and observes mount/root `class` and `style` mutations, media query changes, and CSS transition windows. That lets CSS class toggles, inherited `:root` variables, and `@property` transitions drive the WebGL/WebGPU canvas without reviving the older Scene3D Live event path.

### Shared planner, backend parity, and WebGPU buffer fixes

The new shared planner owns pass buckets, command sequencing, CSS-var resolution, scene-filter parsing, and buffer cache helpers. WebGL and WebGPU now expose parity command logs in tests, which locks both backends to the same prepared command sequence.

WebGPU point rendering now uses per-entry cached GPU buffers through `sceneCachedBuffer()` for point uniforms and particle storage data, avoiding the old shared-buffer churn on point-heavy scenes. Regression coverage guards against reintroducing the previous `pointsUniformBuffer` write-every-entry pattern.

### `@scene3d` and post-FX CSS hooks

The CSS package can extract `@scene3d` declarations and mirrors plain `scene-filter:` CSS into a custom property consumed by the planner. `scene-filter: bloom(...) vignette(...) color-grade(...)` maps into the scene post-processing chain, parallel to the browser's `filter:` shape but scoped to Scene3D.

## v0.17.24

TinyGo WASM runtime builds now ship a slim core runtime by default.

### `gosx build` — TinyGo core runtime drops below 225KB gzip

The TinyGo path now builds with `-no-debug` and `-panic=trap`, then uses a `gosx_tiny_runtime` build tag to keep optional browser exports out of the core island/engine runtime. The slim TinyGo runtime keeps the core exports used by GoSX pages:

- `__gosx_hydrate`, `__gosx_action`, `__gosx_dispose`
- shared-engine exports: `__gosx_hydrate_engine`, `__gosx_tick_engine`, `__gosx_render_engine`, `__gosx_engine_dispose`
- shared signal exports: `__gosx_set_shared_signal`, `__gosx_get_shared_signal`, `__gosx_set_input_batch`

The optional browser-side exports are still compiled into normal Go/WASM builds, but TinyGo omits them by default:

- `__gosx_text_layout`, `__gosx_text_layout_metrics`, `__gosx_text_layout_ranges` — the JS bootstrap already provides the public `window.__gosx_text_layout*` API and adopts a WASM implementation only when one is present.
- `__gosx_highlight` — used by the dashboard example when available, with plain-text fallback.
- `__gosx_crdt_*` — the first-party Go `crdt` package and hub sync path remain available; these direct browser exports no longer ride along on every TinyGo island page.

Set `GOSX_TINYGO_FULL_RUNTIME=1` during `gosx build` to keep the full TinyGo export set for applications that call those optional globals directly.

Measured release output:

| Runtime | Raw | gzip estimate |
|---|---:|---:|
| Standard Go WASM fallback | ~6 MB | ~2 MB |
| v0.17.23 TinyGo + `wasm-opt -Oz` | 1,417,044 bytes | 484 KB |
| v0.17.24 TinyGo full exports + `wasm-opt -Oz` | 1,090,196 bytes | 372 KB |
| v0.17.24 TinyGo core + `wasm-opt -Oz` | 654,211 bytes | 223 KB |

## v0.17.23

TinyGo-backed WASM runtime builds ship again.

### `gosx build` — TinyGo works from a pruned WASM module graph

Production builds already tried TinyGo before falling back to the standard Go WASM compiler, but the attempt never reached GoSX code on current developer machines. The installed TinyGo was already current (`0.40.1`), but TinyGo 0.40.1 only accepts Go 1.19 through Go 1.25. GoSX's root module now requires Go 1.26, and a few non-WASM tooling dependencies also require Go 1.26, so TinyGo exited during module loading and `gosx build` silently produced the full standard-Go runtime.

The build now constructs a temporary scratch module for the TinyGo attempt:

- derives the real `GOOS=js GOARCH=wasm` dependency closure with `go list -deps -json`
- copies only the GoSX packages in that closure into the scratch module
- writes a minimal `go.mod` with the external modules that the WASM runtime actually imports
- pins the scratch module directive to `go 1.25`
- preserves `go.sum` for checksum reuse

For the current runtime, that trims the external graph to `github.com/odvcencio/turboquant` and `github.com/rivo/uniseg` instead of asking TinyGo to load the full project graph.

### TinyGo toolchain fallback for Go 1.26 hosts

When the active `go` binary is too new for TinyGo, `gosx build` now retries the TinyGo compile against compatible installed Go SDKs. It checks `GOSX_TINYGO_GOROOT`, `$HOME/sdk/go1.*`, and `/usr/local/go`, filters to Go 1.19 through Go 1.25, picks the newest compatible root, and runs TinyGo with that root first on `PATH` plus `GOTOOLCHAIN=local`.

On the release machine, the build used Go 1.25.9 at `$HOME/sdk/go1.25.9`, then applied `wasm-opt -Oz`.

Measured release output:

| Runtime | Raw | gzip estimate |
|---|---:|---:|
| Standard Go WASM fallback | ~6 MB | ~2 MB |
| TinyGo + `wasm-opt -Oz` | 1,417,044 bytes | 484 KB |

This keeps the standard Go fallback intact for environments without TinyGo or a compatible Go SDK, but makes the fast path work on the current GoSX toolchain.

## v0.17.22

Four loosely-related wins that all surfaced while investigating Scene3D performance on the m31labs.dev galaxy page:

1. A new `gosx/visual` package + `gosx visual` CLI for pixel-level regression testing
2. Scene3D critical-path bundle shrunk by 35KB via two new lazy sub-feature splits (GLTF loader, animation mixer)
3. First-render deferred so WebGL buffer upload doesn't block LCP
4. `gosx perf` reports now flag software-GPU environments so automated gates don't chase ghost regressions

### `visual` — new package for pixel-level regression testing

A dedicated `visual/` package and `gosx visual` CLI for catching unintended rendering changes. Uses the existing `perf.FindChrome` integration to auto-select between a remote `CHROME_WS_URL` (for in-cluster perf browsers) and a locally-launched Chrome, so the same API works for developer-machine runs, CI jobs, and scheduled in-cluster audits.

Three public entry points:

- **`Capture(ctx, url, CaptureOptions)`** — navigates with a viewport, waits for a selector + settle period, optionally runs a JS snippet to hide dynamic UI chrome, returns PNG bytes.
- **`Diff(baseline, current)`** — pixelmatch comparison with a side-by-side diagnostic image when dimensions differ. Mismatched pixels highlighted red on a grey-washed background for human review.
- **`Assert(ctx, url, AssertOptions)`** — capture + diff + baseline IO + threshold gate in one call. Writes a baseline when `Update=true`, returns `*AssertMismatch` (with diff path, current-capture path, mismatch count, diff percentage) when drift exceeds threshold.

`gosx visual [flags] <url>` exposes the full flag surface — `--update`, `--baseline`, `--threshold`, `-w/-h/--scale`, `--wait`, `--wait-selector`, `--selector`, `--eval`, `--timeout`, `--diff`, `--json`.

**Scene3D determinism note:** For visual regression against Scene3D pages, consumers should honor a `?__gosx_visual_seed=HASH` query param in their scene props loader and derive the RNG seed from it — see `app/galaxy.go` in the m31labs.dev reference app for a working pattern (multiple named seeds map to canonical frozen moments of the galaxy's time-based palette system). Rotation phase remains driven by requestAnimationFrame even when particles are seeded, so a small `--threshold 0.2` absorbs rotation drift between captures while still catching palette changes.

`github.com/orisano/pixelmatch` is promoted from transitive-only to a direct dependency so `visual/` can import it without relying on chromedp pulling it in.

### `scene3d` — lazy sub-feature bundles shrink main payload by 35KB

Two more subsystems extracted from `bootstrap-feature-scene3d.js` into on-demand chunks, following the same pattern as v0.17.16's WebGPU split. Pages that don't use these features now skip the parse cost entirely:

| Bundle | v0.17.21 | v0.17.22 | Loading |
|---|---|---|---|
| `bootstrap-feature-scene3d.js` | 540 KB | **505 KB** | eager |
| `bootstrap-feature-scene3d-gltf.js` | *(bundled)* | **24 KB** | lazy |
| `bootstrap-feature-scene3d-animation.js` | *(bundled)* | **13 KB** | lazy |

**GLTF loader** (`19-scene-gltf.js`) moved into `bootstrap-feature-scene3d-gltf.js` behind a new `ensureGLTFFeatureLoaded()` helper in `20-scene-mount.js`. `loadSceneModelAsset()` awaits the chunk the first time it encounters a `.glb`/`.gltf` URL. Pages with only programmatic geometry (points, lines, procedural meshes, particle systems, data viz — the majority of Scene3D consumers) never fetch the chunk. m31labs.dev's galaxy page confirms zero network traffic for GLTF.

**Animation mixer** (`19a-scene-animation.js`) moved into `bootstrap-feature-scene3d-animation.js` and exposed via `window.__gosx_ensure_scene3d_animation_loaded` so consumers can lazy-load the keyframe mixer / bone math before driving animations. Scenes with only transform spins or auto-rotation never fetch this chunk.

Each sub-feature publishes its API through a window global (`__gosx_scene3d_gltf_api`, `__gosx_scene3d_animation_api`) so the main bundle can bridge across IIFE boundaries without touching the original `sceneLoadGLTFModel` / `createSceneAnimationMixer` function bodies.

**Hashed URL hints for immutable caching** — the lazy loaders default to unhashed compat URLs (`/gosx/bootstrap-feature-scene3d-gltf.js`) which the server resolves through the manifest but which the browser can't cache immutably. New `data-gosx-scene3d-gltf-url` and `data-gosx-scene3d-animation-url` attributes on the main `<script defer data-gosx-script="feature-scene3d">` tag carry the hashed URLs (`...-gltf.HASH.js`). A new `resolveSceneSubFeatureURL()` helper in `20-scene-mount.js` reads the dataset and falls back to the unhashed URL only when the attribute isn't present (dev mode, manual integration). First lazy-load now hits `Cache-Control: max-age=31536000 immutable`.

**Plumbing** extends through `buildmanifest` (two new `HashedAsset` slots), `cmd/gosx/build.go` (hash + copy at `gosx build` time), `server/runtime_assets.go` (new compat cases), and `island/island.go` (path storage, `versionCompatRuntimePath` init, compat-hash lookup, allow-list entries, `SetBootstrapFeatureScene3D{GLTF,Animation}Path` setters wired into `ApplyBuildManifest`). One new `.js` file and one new test `HashedAsset` slot per sub-feature — the pattern is now cheap enough to repeat for future splits (PBR, shadows, labels, etc.).

**Cumulative scene3d critical-path savings since v0.17.8:** 658 KB → **505 KB**, **-153 KB** (-23%).

### `scene3d` — defer first `renderFrame` to yield LCP ahead of WebGL init

The mount factory previously called `renderFrame(0)` synchronously after `await sceneModelHydration`. On hardware GPUs that's a ~50-200ms block for vertex buffer upload + shader compile; on SwiftShader software WebGL (headless-shell, WSL2 without GPU passthrough) it balloons to 1-2 seconds of blocking work straddling LCP.

New `scheduleInitialRender()` uses the best-available scheduling primitive to push the first WebGL draw one frame later:

1. `scheduler.postTask({ priority: "user-visible" })` — Chrome 94+, Firefox 126+
2. `requestAnimationFrame` — universal, paints on next vsync
3. `setTimeout(0)` — last-resort task-queue defer

Total work is identical but LCP fires on the pre-existing CSS/DOM content one frame earlier, the site stays interactive during galaxy load, and headless visual-regression captures / CI perf profiles aren't dominated by SwiftShader shader-compile blocking that has nothing to do with real user experience.

### `perf` — software GPU detection + nil-safe WebGL info query

Two fixes to make `gosx perf` reliable in headless environments.

**Software GPU detection.** When `gosx perf` runs in headless Chrome without GPU passthrough (CI, cluster perf audits, WSL2 dev machines, headless-shell screenshot tooling), Chrome falls back to SwiftShader software rasterization. Scene3D frame timings, shader-compile blocking, and main-thread long tasks on that path are dominated by software-GPU latency and do NOT reflect real user experience. Previously `gosx perf` reported those numbers with no qualifier.

Two new helpers on `WebGLInfo`:

```go
func (*WebGLInfo) IsSoftwareRendered() bool
func (*WebGLInfo) SoftwareRendererName() string
```

Pattern-match the unmasked `GL_RENDERER` + `GL_VENDOR` strings against known software rasterizers (SwiftShader, Mesa llvmpipe/softpipe, Apple Software Renderer, Microsoft Basic Render Driver, generic "software rasterizer"). When detected, the perf report now emits a visible warning banner above the GPU Context section:

```
  ⚠  Software GPU detected (SwiftShader)
     Scene3D frame timings, shader-compile blocking, and main-thread
     long tasks below are software-emulated and do NOT reflect what real
     users on hardware GPUs experience. Run this profile against a browser
     with a real GPU for accurate Scene3D numbers.
```

**Nil-safety in `instrument.js queryWebGLInfo`.** The `vendor` and `renderer` fields were assigned directly from `ctx.getParameter()` without the `|| ""` fallback the other fields had, so lost or restricted contexts produced JSON `null` instead of empty strings. The Go-side software-GPU detection pattern-matches strings and needed empty strings, not nulls. Also added a fresh-canvas fallback probe: when the existing scene3d canvas has a lost/stale context (every `getParameter` returns null — happens when Scene3D has hit a shader-compile error path that left the original context unusable), we create a throwaway 1x1 canvas, grab a clean WebGL2 context from the browser/driver, and read vendor/renderer/etc. from that. Preserves diagnostics when the main scene context is unusable.

## v0.17.21

Scene3D SSR hot-path optimization + end-to-end benchmark coverage across `scene`, `route`, and `island`. Three tasks resolved in one release.

### `Props.GoSXSpreadProps` — **378 → 105 allocs (-72%)**

`Props.GoSXSpreadProps` is the public entry point the file-route renderer calls on every `<Scene3D {...data.galaxy}>` server render. The pre-v0.17.21 implementation called `Props.LegacyProps()` which recursively built a deep `map[string]any` tree via `SceneIR().legacyProps()` — about 350 interface-boxing allocations per render plus nested `map[string]any` for every object/model/light/sprite/label. On m31labs.dev's homepage galaxy scene that was the single biggest allocation site in the SSR path.

`MarshalJSON` already had the optimized path from v0.16.5: `legacyBaseProps()` for the shallow scalar props, plus `json.Marshal(SceneIR())` wrapped as `json.RawMessage` under the `"scene"` key. This release extracts that fast-path body into a new internal helper:

```go
func (p Props) spreadPropsFast() map[string]any {
    base := p.legacyBaseProps()
    sceneIR := p.SceneIR()
    if !sceneIR.isZero() {
        if sceneBytes, err := json.Marshal(sceneIR); err == nil {
            base["scene"] = json.RawMessage(sceneBytes)
        }
    }
    return base
}
```

and rewires three public methods onto it:

- **`GoSXSpreadProps`** — used to call `LegacyProps()` (378 allocs) then add `programRef` and `capabilities`. Now calls `spreadPropsFast()` and adds the same two extras. **105 allocs** on the 20-mesh mixed scene fixture.
- **`MarshalJSON`** — was inlining the fast-path body directly. Now delegates to `spreadPropsFast()` + `json.Marshal`. Same alloc count (128), zero semantic change, one less source of drift.
- **`RawPropsJSON`** — used to call `LegacyProps()` + `json.Marshal(values)` (two map walks, 378+ allocs). Now delegates to `MarshalJSON()` directly. **126 allocs**.

`LegacyProps` is preserved as-is because exported scene package tests still type-assert `legacy["scene"].(map[string]any)` to inspect the nested tree. It's effectively a test-only export now; none of the three hot-path methods use it anymore.

### `canonicalizeEnginePropValue` now passes `json.RawMessage` through unchanged

Downstream of `GoSXSpreadProps`, the route file-renderer calls `marshalEngineProps → canonicalizeEnginePropsMap → canonicalizeEnginePropValue` to normalize key casing (PascalCase vs camelCase) before marshaling the final `engine.Config.Props` bytes. `canonicalizeEnginePropValue` recurses through nested maps and slices — without a special case, a `json.RawMessage` (which is a `[]byte`) would be iterated byte by byte, boxed into individual `interface{}` values, and the whole spread optimization would evaporate (plus the output would be corrupt).

Added an early type-assertion at the top of `canonicalizeEnginePropValue`:

```go
if _, ok := value.(json.RawMessage); ok {
    return value
}
```

`json.Marshal` handles `json.RawMessage` natively — it splices the raw bytes directly into the output without re-marshaling — so pass-through is both correct and fast.

### Latent bug: `ModelIR.MarshalJSON` was missing

`ModelIR` embeds `ObjectIR` by value:

```go
type ModelIR struct {
    ObjectIR
    Src       string  `json:"src,omitempty"`
    ScaleX    float64 `json:"scaleX,omitempty"`
    // ... six more model-specific fields
}
```

Go's method promotion made `json.Marshal(modelIR)` dispatch to `ObjectIR.MarshalJSON` — which only emits the `ObjectIR` half via its `objectAlias` type-alias trick, silently dropping every `ModelIR`-local field. The old map-building path in `legacyModels` sidestepped this because it built the record manually; the new direct-marshal path hit it as soon as a typed scene with a `Model` node reached `spreadPropsFast`. `TestDefaultFileRendererSupportsTypedScenePropsSpread` caught it immediately.

Added a proper `ModelIR.MarshalJSON` using the same alias trick as `ObjectIR.MarshalJSON`:

```go
func (m ModelIR) MarshalJSON() ([]byte, error) {
    type objectAlias ObjectIR
    type modelWire struct {
        objectAlias
        Points    []linePointWire `json:"points,omitempty"`
        Src       string          `json:"src,omitempty"`
        ScaleX    float64         `json:"scaleX,omitempty"`
        ScaleY    float64         `json:"scaleY,omitempty"`
        ScaleZ    float64         `json:"scaleZ,omitempty"`
        Static    *bool           `json:"static,omitempty"`
        Animation string          `json:"animation,omitempty"`
        Loop      *bool           `json:"loop,omitempty"`
    }
    return json.Marshal(modelWire{
        objectAlias: objectAlias(m.ObjectIR),
        Points:      toLinePointsWire(m.Points),
        // ... rest of fields
    })
}
```

The shadow `Points` field on `modelWire` wins over the embedded `ObjectIR.Points` by Go's field resolution rules (shallower depth wins), so the canonical `linePointWire` wire shape is emitted.

### Benchmark coverage — three .dmj files updated

**`scene/bench.dmj`** gains five new benchmarks:

| benchmark | allocs | ns/op | context |
|---|---|---|---|
| `PropsSpreadPropsFast` | 103 | 99μs | Direct measure of the new helper |
| `PropsGosxSpreadProps` | 105 | 98μs | Public entry with cap + ref adds |
| `PropsRawJson` | 126 | 131μs | Engine-manifest emitter |
| `PropsMarshalGalaxy` | 383 | 588μs | 80-mesh galaxy fixture |
| `SceneIrGalaxy` | 172 | 86μs | Graph → SceneIR lowering isolated |

Plus a new `benchGalaxyScene` test helper — a production-shaped ~80-sphere fixture approximating m31labs.dev's homepage galaxy engine, used by the larger benches to catch accidental quadratic drift in the lowerer and marshal as scene complexity grows.

**`route/bench.dmj`** gains four engine-props end-to-end benchmarks (task #13 — the "engine/Scene3D end-to-end" piece):

| benchmark | allocs | ns/op | context |
|---|---|---|---|
| `EnginePropsSceneSpread` | 73 | 30μs | Just `marshalEngineProps` on a pre-spread map |
| `EnginePropsSceneEndToEnd` | 171 | 122μs | Full `GoSXSpreadProps + canonicalize + marshal` |
| `EnginePropsGalaxyEndToEnd` | 433 | 438μs | Same pipeline, 80-mesh scale |
| `SceneIrGalaxyLower` | 172 | 67μs | Isolated lowering via cross-package helper |

Galaxy scene pays roughly **5 allocs per mesh** through the full pipeline — linear in node count, which is the expected shape and the regression trip-wire for future refactors. Route bench helpers gain `benchScene3DProps` / `benchGalaxyScene3DProps` — inlined mirrors of the scene fixtures so the route package can benchmark the full cross-package SSR pipeline without adding exports that only tests would use.

**`island/bench.dmj`** gains four end-to-end coverage benches (task #12):

| benchmark | allocs | ns/op | context |
|---|---|---|---|
| `ToggleSsrRender` | 8 | 0.9μs | Fills the SSR coverage gap for the 4th fixture |
| `MultiIslandSsrRender` | 100 | 10.3μs | 10-island page SSR (typical prod page) |
| `FormTypingBurst` | 204 | 30μs | 5 rapid field dispatches in sequence |
| `CounterHydrationRoundTrip` | 70 | 11.7μs | NewIsland + 2 Dispatch + Reconcile |

The multi-island bench measures aggregate SSR cost at realistic page sizes — 10 allocs per island × 10 islands = 100 allocs total, which matches single-island measurements exactly and confirms there's no per-island overhead (manifest registration, program lookup, etc.) above what the counter SSR already pays. `FormTypingBurst` simulates the common pattern of typing into a form field (change-change-change-change-submit) so interaction-burst performance regressions would surface clearly.

## v0.17.20

Third fix in the WebGPU sub-chunk ordering chase. `s.async = false` on a dynamically-inserted `<script>` element is supposed to force ordered-deferred execution (i.e., run the script in document order, behind any parser-inserted `defer` scripts), but chromedp's headless Chromium — and likely several real builds — still raced the webgpu sub-chunk ahead of `bootstrap-feature-scene3d.js`. When the sub-chunk won the race, its IIFE's early-return guard fired:

```js
if (!window.__gosx_scene3d_api) {
  console.warn("[gosx] scene3d-webgpu chunk loaded without main scene3d bundle");
  return;
}
```

and `window.__gosx_scene3d_webgpu_api` was never published, so `sceneWebGPUAvailable()` stayed false for the life of the page and the mount silently stayed on WebGL.

Fix: gate the dynamic script insertion on `DOMContentLoaded` instead. By the time DCL fires, all parser-inserted defer scripts have already executed, so `__gosx_scene3d_api` is guaranteed to be in place when the sub-chunk runs. Fall through to immediate insertion if `readyState !== "loading"`, which covers pages where the inline script runs after DCL somehow.

```go
b.WriteString(`<script>if(navigator.gpu){var _w=function(){`)
b.WriteString(`var s=document.createElement('script');s.async=false;`)
b.WriteString(`s.dataset.gosxScript='feature-scene3d-webgpu';s.src=`)
b.WriteString(htmlJSStringLiteral(webgpuPath))
b.WriteString(`;document.head.appendChild(s);};`)
b.WriteString(`if(document.readyState==='loading'){`)
b.WriteString(`document.addEventListener('DOMContentLoaded',_w);`)
b.WriteString(`}else{_w();}}`)
b.WriteString("\x3c/script>")
```

The delay to sub-chunk load is bounded by DCL, which for a scene3d page is typically ~400ms after the main bundle completes — acceptable since the main bundle's scene mount code falls back to WebGL gracefully while waiting.

Verified end-to-end on m31labs.dev: the "scene3d-webgpu chunk loaded without main scene3d bundle" warning is gone. The only remaining console warning is the probe's diagnostic that SwiftShader can't create a device, which is exactly what the v0.17.17 probe is supposed to surface.

## v0.17.19

First attempt at the sub-chunk ordering fix: set `s.async = false` on the dynamically-inserted `<script>` element. Superseded by v0.17.20 once it became clear the flag isn't reliably honored in every Chromium build. Kept because the flag is still the right intent — it just isn't sufficient on its own, and combining it with a DCL gate produces a robustly-ordered load in every browser.

## v0.17.18

Two related fixes in the inline WebGPU sub-chunk loader, both shipped latent in v0.17.16 and only surfaced after a real scene3d page went into production:

### Inline `<script>` emitted literal `\x3c/script>`

The inline loader was written with a Go raw-string (backtick) literal:

```go
b.WriteString(`<script>if(navigator.gpu){var s=document.createElement('script');...}\x3c/script>`)
```

Raw-string literals don't process `\x` escapes, so the HTML contained the literal seven characters `\x3c/script>` instead of `</script>`. Browsers scanned the `<script>` body for `</script>` (which wasn't there), found the next real `</script>` in the page much later, and parsed the entire intervening text as script source. JavaScript then hit `}\x3c/script>...` and threw `SyntaxError`, silently dropping the whole IIFE — so the `if(navigator.gpu){...}` check never ran on any page since v0.17.16, and the WebGPU sub-chunk was never dynamically loaded.

Fix: split the string so the closing `</script>` comes from a double-quoted Go string where `\x3c` is processed correctly:

```go
b.WriteString(`<script>if(navigator.gpu){...};document.head.appendChild(s);}`)
b.WriteString("\x3c/script>")
```

### Probe used `powerPreference: "high-performance"`

The module-level adapter probe in `16z-scene-webgpu-probe.js` requested an adapter with `{ powerPreference: "high-performance" }`. On some headless / server Chromium backends (notably SwiftShader and certain Linux Mesa / ANGLE builds) that hint causes `requestAdapter()` to return null where the unbounded request succeeds — there's no discrete GPU to match the preference against and Chromium won't fall back to the integrated path automatically.

Dropped the hint. We don't have a discrete-vs-integrated selection need here; any working device is better than none. Also added `console.warn` diagnostics to the probe's `null`-adapter, `null`-device, and `catch` branches so probe failures surface in the `gosx perf` console-capture section instead of silently disabling WebGPU.

## v0.17.17

Fix for the "shader / context-loss symptoms when forcing the GPU renderer" bug report against v0.17.15 / v0.17.16.

### Root cause: canvas tainted before device was verified

`createSceneWebGPURenderer` in `16a-scene-webgpu.js` called `canvas.getContext("webgpu")` synchronously at factory construction time, **before** any adapter or device had been confirmed. Once a canvas has been bound to a `webgpu` context it can't be reused for `webgl2` / `webgl`, so any subsequent WebGL fallback fails.

The pre-v0.17.17 sequence that reproduced the bug:

1. Module-level probe in 16z: `requestAdapter()` resolves with a non-null adapter (SwiftShader, partial mobile GPU, broken ANGLE backend) — probe flips `_webgpuAdapterReady = true`
2. `sceneWebGPUAvailable()` returns true, scene mount calls `createSceneWebGPURenderer(canvas)`
3. Inside the factory: `canvas.getContext("webgpu")` taints the canvas
4. `startInit()` is called, async `adapter.requestDevice()` throws — device creation actually fails on this backend
5. `initFailed = true`, `render()` becomes a no-op
6. Mount has no working renderer and **no clean canvas to fall back to WebGL with** — the scene never renders, user sees "no shaders, context loss"

The pre-v0.17.17 probe only verified `requestAdapter()`; it never attempted `requestDevice()`. That's the gap — adapters are available on many backends where devices aren't.

### Fix: full-lifecycle probe + synchronous factory

**`16z-scene-webgpu-probe.js`** now chains `requestAdapter().then(a => a.requestDevice()).then(d => { ... })` and only flips `_webgpuAdapterReady = true` when the full chain succeeds. Partial implementations (adapter OK, device fails) are detected at probe time, so `sceneWebGPUAvailable()` returns false and the canvas is never touched. The probe caches the device and exposes it through `window.__gosx_scene3d_webgpu_probe()`:

```js
window.__gosx_scene3d_webgpu_probe = function() {
  return {
    adapter: _webgpuAdapterProbe,
    device: _webgpuDeviceProbe,
    ready: _webgpuAdapterReady,
  };
};
```

Device-loss after probe resolution also invalidates the probe (`device.lost.then(...)`), so a transient success followed by device death still lets the next mount fall through to WebGL.

**`createSceneWebGPURenderer`** in `16a-scene-webgpu.js` is now synchronous. It reuses the probed device instead of requesting a fresh one:

```js
var probe = _externalProbe();
if (!probe || !probe.ready || !probe.adapter || !probe.device) return null;
var adapter = probe.adapter;
var device = probe.device;
// Only NOW taint the canvas.
var gpuCtx = canvas.getContext("webgpu");
if (!gpuCtx) return null;
```

The previous two-stage `.then(requestAdapter).then(requestDevice)` setup inside `startInit` was collapsed into a synchronous `initGPUResources` IIFE wrapped in `try/catch` — if any step fails (shader compile, buffer allocation, texture creation) the factory returns null with a warning.

### Net effect

- **Headless Chromium / SwiftShader / CI**: probe catches the device-creation failure at page load, `sceneWebGPUAvailable()` stays false, mount uses WebGL with an **untouched canvas**, scene renders normally. No shader errors, no context loss.
- **Real Chrome desktop with working Vulkan/D3D12**: probe succeeds, factory reuses the probed device (no extra round-trip), WebGPU renderer works as before.
- **Any backend where adapter works but device creation fails**: same clean fallback to WebGL.

The bug-fix was validated against m31labs.dev in chromedp headless: 586+ frames rendered cleanly, no console errors, only the probe's own diagnostic warning (`WebGPU probe failed: requestDevice returned null`) surfacing — which is exactly the signal the fix is supposed to produce.

## v0.17.16

Two features shipped together: the second-pass WebGPU renderer code split, and a new `perf compare` subcommand for diffing two profile reports.

### Scene3D WebGPU renderer moved to a lazy sub-feature chunk

Coverage data from v0.17.14 on the m31labs.dev homepage showed that **only 26% of `bootstrap-feature-scene3d.js` (643 KB) was actually executed** on a WebGL-rendered galaxy page — about 475 KB of dead bytes. A big chunk of that was `16a-scene-webgpu.js` (108 KB) and `16b-scene-compute.js` (28 KB): the WebGPU renderer and compute-particle code sitting dead in the bundle on every page that uses WebGL.

This release splits them out into a new async bundle `bootstrap-feature-scene3d-webgpu.js` (120 KB raw / ~55 KB gzip) that loads only when `navigator.gpu` exists. The main `bootstrap-feature-scene3d.js` shrinks from **643 KB → 527 KB (-117 KB / -18%)** on every WebGL page — Safari, Firefox on most platforms, and any page with `ForceWebGL`.

Structural changes:

- **`10-runtime-scene-core.js`** extends `window.__gosx_scene3d_api` with the PBR/shadow/post-fx helpers the webgpu renderer needs (`scenePBRDepthSort`, `scenePBRObjectRenderPass`, `scenePBRProjectionMatrix`, `scenePBRViewMatrix`, `sceneShadowLightSpaceMatrix`, `sceneShadowComputeBounds`, `resolvePostFXFactor`, `resolveShadowSize`, `sceneColorRGBA`). These are function declarations in files 11-16 of the main scene3d bundle, hoisted into the IIFE scope, so the `__gosx_scene3d_api` literal in file 10 captures them via `typeof X === "function" ? X : undefined` guards.

- **`16z-scene-webgpu-probe.js`** (new, stays in main scene3d bundle) owns the `navigator.gpu.requestAdapter()` probe and the `sceneWebGPUAvailable()` / `createSceneWebGPURendererOrFallback()` stubs. The stubs dispatch to `window.__gosx_scene3d_webgpu_api.createRenderer(canvas)` if and only if the sub-chunk has loaded AND the adapter probe succeeded. (This file is reworked in v0.17.17 to also verify device creation.)

- **`26e-feature-scene3d-webgpu-prefix.js` / `26e-feature-scene3d-webgpu-suffix.js`** (new) wrap the sub-chunk as its own IIFE. The prefix destructures all shared helpers from `window.__gosx_scene3d_api`. The suffix publishes the renderer factory to `window.__gosx_scene3d_webgpu_api`.

- **`16a-scene-webgpu.js`** drops its inline adapter probe (now owned by 16z) and reads the shared probe via `_externalProbe()`.

- **`island/island.go` `RenderEntrypoints`** emits a gated inline loader right after the main scene3d script tag:

```html
<script>if(navigator.gpu){var s=document.createElement('script');s.defer=true;s.dataset.gosxScript='feature-scene3d-webgpu';s.src="...";document.head.appendChild(s);}</script>
```

Safari and Firefox-on-most-platforms skip the download entirely because `navigator.gpu` doesn't exist; Chromium browsers fetch the sub-chunk in parallel with the main scene3d chunk so the mount can pick WebGPU on the first render when available.

Build manifest, asset copy, runtime asset resolver, HTTP handler allow-list, and version-compat path whitelist all updated to include the new bundle (`bootstrap-feature-scene3d-webgpu.js`) alongside the main scene3d one.

*Note: v0.17.16 shipped with two latent bugs in the inline loader that weren't discovered until v0.17.18 — the `\x3c/script>` raw-string issue and the `powerPreference: "high-performance"` probe problem. Both fixed subsequently. The split itself was correct; only the gating script was broken.*

### `gosx perf compare` — side-by-side profile diff

New subcommand: `gosx perf compare baseline.json candidate.json`. Reads two `gosx perf --json` reports, diffs every tracked metric (TTFB, DCL, LCP, CLS, long-task count/total, TBT, scene p50/p95/p99, hub bytes, network bytes, JS coverage ratio/used/total), and prints a table with baseline/candidate/Δ%/status columns. Metrics that move the wrong way by more than `--threshold` (default 5%) are marked `⚠ regression`; improvements get `↓ improved` or `↑ improved` depending on direction. Anything under the threshold prints `~`.

Exit code is 1 if any metric regressed beyond threshold, making it CI-gateable. `--json` flag dumps the comparison as JSON.

New exports in `perf/compare.go`:

- `LoadReport(path)` — reads a JSON report, normalizes single-page reports so `Pages[0]` is always populated
- `CompareReports(baseline, candidate)` — produces a `Comparison{Metrics []ComparedMetric}`
- `FormatComparison(cmp, threshold)` — renders the side-by-side table
- `AnyRegression(cmp, threshold)` — boolean for CI gating
- `ComparedMetric.IsRegression(threshold)` — per-metric check respecting `Direction` (LowerBetter for timing metrics, HigherBetter for coverage ratio)

First in-anger use: diffing m31labs.dev before/after the WebGPU split + kinetic.js minification deploy showed **LCP -50%, TBT -60%, long-task total -52%, JS shipped -17%** on Pixel 7 @ 4× CPU throttle.

## v0.17.15

New feature in `perf`: heap snapshot capture via CDP `HeapProfiler.takeHeapSnapshot`.

- **`perf.TakeHeapSnapshot(d *Driver)`** and **`perf.TakeHeapSnapshotAfterGC(d *Driver)`** stream the snapshot through Chrome's `EventAddHeapSnapshotChunk` sequence, concatenate the JSON chunks, and return the assembled document as bytes ready to write to a `.heapsnapshot` file. Load the file in Chrome DevTools' Memory panel for retainer analysis, leak detection, and before/after comparisons. The `AfterGC` variant runs `HeapProfiler.collectGarbage` before capturing so the snapshot reflects live retention rather than ephemeral allocation churn.

- **`perf.QueryMemoryStats(d *Driver)`** reads `performance.memory` plus document DOM node count via a single JS eval and returns a lightweight `MemoryStats{JSHeapUsedMB, JSHeapTotalMB, JSHeapLimitMB, DOMNodeCount}`. Cheap enough to run between scenario interactions for delta checks without paying the full snapshot cost.

- **`gosx perf --heap-snapshot <path>`** CLI flag captures the final page state after all interactions have run, GC'd first. On m31labs.dev the homepage snapshot lands at ~5 MB — small enough to ship as a CI artifact for diffing.

Like v0.17.14's coverage capture, both `HeapProfiler.enable()` and `TakeHeapSnapshot` are called via `cdp.WithExecutor(d.ctx, chromedp.FromContext(d.ctx).Target)` because their Do methods return non-`error` values and don't satisfy the `chromedp.Action` interface.

## v0.17.14

JS block-level coverage capture: per-script used-vs-total byte breakdown from CDP `Profiler.startPreciseCoverage`. The measurement that tells you how much of each shipped bundle is actually executing on a given page.

### `perf.CaptureCoverage(d, during func() error) ([]CoverageEntry, error)`

Wraps a driver callback with `Debugger.enable` + `Profiler.enable` + `Profiler.startPreciseCoverage(WithCallCount(false), WithDetailed(true))`. After the callback runs, pulls coverage via `Profiler.takePreciseCoverage` and resolves each script's total source size via `Debugger.getScriptSource(scriptID)` — Chrome's coverage only reports executed byte ranges, not absolute sizes, and network `Content-Length` is unreliable for streamed scripts.

The coverage algorithm is worth documenting because the Chrome block format is easy to get wrong. With detailed block-level coverage enabled and call counts disabled, Chrome emits per-function `FunctionCoverage{Ranges []CoverageRange}` where `range.Count > 0` means executed and `range.Count == 0` means unreached. Count-0 ranges are non-overlapping leaves (if a block never ran, no child range was emitted inside it), so the correct `used` calculation is:

```go
unused := 0
for _, fn := range script.Functions {
  for _, r := range fn.Ranges {
    if r.Count == 0 {
      unused += int(r.EndOffset - r.StartOffset)
    }
  }
}
used := total - unused
```

The first version of this code summed `count > 0` ranges directly and produced "100% used" for every script (because outer function ranges always include their inner unused blocks). The `total - unused` formulation is correct for both partial functions and whole-function count=0 (never-called) cases.

Results sorted by unused bytes descending so the biggest split opportunities surface first. `gosx perf --coverage` emits a `JS Coverage` section in `FormatTable`:

```
  JS Coverage (used / total)
      …e/bootstrap-feature-scene3d.e10b9a8e2f70a20e.js  26.0%   167.4 KB / 643.1 KB
      …s/runtime/bootstrap-runtime.0ce4c5ebe39aaf9f.js  30.4%    56.1 KB / 184.5 KB
      /gosx/bootstrap-feature-engines.js                 8.7%     5.3 KB /  61.4 KB
      /kinetic.js                                       41.0%     9.5 KB /  23.1 KB
    Overall                 26.2%  (10 scripts, 261.2 KB used / 997.9 KB total)
```

### The first measurement immediately justified the tool

On the m31labs.dev homepage galaxy page, **only 26.2% of 998 KB of shipped JavaScript is actually executing** — 737 KB of dead code per page load. Top offenders:

- `bootstrap-feature-scene3d.js`: 26% used (476 KB dead) — primarily the WebGPU renderer + compute-particle code sitting unused on WebGL pages. Became the second-split target in v0.17.16.
- `bootstrap-runtime.js`: 30% used (128 KB dead) — baseline runtime.
- `bootstrap-feature-engines.js`: **8.7% used** (56 KB dead) — mostly engine-kind-specific mount paths and dispose code that doesn't run during a single page load measurement.
- `kinetic.js`: 41% used (13 KB dead) — custom typography animation library, became the minification target in the m31labs.dev deploy.

## v0.17.13

Three independent `perf` features that together close the "how do we reproduce mobile perf issues in the headless profiler" gap.

### Console + exception capture

**`perf.StartConsoleCapture(d)`** installs CDP `Runtime.consoleAPICalled` and `Runtime.exceptionThrown` listeners. Captures warnings, errors, asserts, and uncaught exceptions by default (info/log/debug filtered out as noise); `StartConsoleCaptureAll` keeps everything. Entries land in `PageReport.ConsoleEntries` and print in a new `Console` section of `FormatTable`:

```
  Console
    Counts                  exceptions:1  errors:1  warnings:1
      warn    this is a warning from the test page
      error   this is an error from the test page
      exception Error: uncaught explosion   at file:///tmp/test.html:9:26
```

Silent errors are one of the most common causes of "feature broken on mobile" bugs that don't surface in dev, so the capture is on by default in every `gosx perf` run — no opt-in flag.

### CPU throttling

**`perf.ApplyCPUThrottle(d, rate)`** wraps `Emulation.setCPUThrottlingRate`. `rate=1` is realtime, `rate=4` is the direct analogue of Chrome DevTools' "4× slowdown" preset (mid-range phone), `rate=6` is low-end. Must be called before `Navigate` for the throttle to cover the initial page load — done automatically by `RunScenario` when `Scenario.CPUThrottle > 1`.

### Mobile device emulation

**`perf.ApplyMobileEmulation(d, profile MobileProfile)`** sets viewport width/height, device scale factor, mobile flag, and user-agent override via `Emulation.setDeviceMetricsOverride` + `Emulation.setUserAgentOverride`. Built-in presets:

- `Pixel7` — 412×915 @ 2.625×, Chrome Android UA
- `iPhone14` — 390×844 @ 3×, Safari iOS UA

**`gosx perf --throttle 4 --mobile pixel7`** — the direct answer to "my site is slow on mobile and I can't reproduce it in desktop devtools".

First run against m31labs.dev at Pixel 7 @ 4× throttle: TBT jumped from 83ms desktop to **849ms** mobile, 24 long tasks, 254ms EventDispatch + 253ms RunMicrotasks at the top of the trace summary — exactly the signal needed to diagnose the reported mobile scroll jank, and the trigger for the WebGPU renderer split in v0.17.16.

## v0.17.12

CDP trace capture + hot-event summary. The piece of instrumentation that gives `gosx perf` a flame chart story.

### `perf.CaptureTrace(d, during)`

Wraps a driver callback with CDP `Tracing.start` / `Tracing.End` using `TransferModeReturnAsStream` + `StreamFormatJSON`, listens for `EventTracingComplete`, drains the returned `IO.StreamHandle` via `IO.Read` until EOF, and returns a Chrome DevTools-format JSON trace. Default category set matches DevTools' Performance panel:

```
devtools.timeline, v8.execute,
disabled-by-default-devtools.timeline,
disabled-by-default-devtools.timeline.frame,
disabled-by-default-devtools.timeline.stack,
disabled-by-default-v8.cpu_profiler,
disabled-by-default-v8.cpu_profiler.hires,
blink.user_timing, latencyInfo, loading, toplevel
```

`blink.user_timing` is the important one — that's where `gosx:ready`, `scene3d-render`, `gosx:island:hydrate:*`, and `gosx:dispatch:*` measures from `instrument.js` show up. Load the resulting `.trace.json` in chrome://tracing, Perfetto (ui.perfetto.dev), or Chrome DevTools' Performance panel (Load profile…).

`CaptureTraceWithCategories` is the custom-category variant. Chunks delivered via `EventDataCollected` are handled as a fallback for older Chrome builds that don't deliver the stream format.

### `perf.SummarizeTrace(trace, topN, minMs)` / `FormatTraceSummary`

Parses a captured trace and returns the top-N longest main-thread events matching an interesting-subset filter (`EvaluateScript`, `v8.compile`, `v8.parseOnBackground`, `CompileScript`, `FunctionCall`, `EventDispatch`, `RunMicrotasks`, `FireAnimationFrame`, `Layout`, `UpdateLayoutTree`, `Paint`, `ParseHTML`, `WebAssembly.Compile`, `WebAssembly.Instantiate`). The toplevel/`RunTask` shells are excluded because they double-count the real work they wrap.

`gosx perf --trace <path>` writes the `.trace.json` and also prints the summary as a `Trace Summary` section in the report:

```
  Trace Summary
    Saved to                /tmp/m31.trace.json
    Top main-thread events
      EventDispatch             276.9ms
      RunMicrotasks             276.8ms
      EvaluateScript             99.6ms  https://m31labs.dev/kinetic.js
      EventDispatch              55.0ms
      FunctionCall               47.9ms  …bootstrap-runtime.0ce4c5ebe39aaf9f.js
      v8.parseOnBackground       32.7ms  …bootstrap-feature-scene3d.e10b9a8e2f70a20e.js
      ...
```

The first measurement on m31labs.dev immediately validated the v0.16.3 Scene3D code-split (v0.17.1): `bootstrap-feature-scene3d.js` parse (33ms) lands on `v8.parseOnBackground` — a background thread — confirming the split moved the bulk of the parse cost off the main thread. The largest remaining main-thread tasks are `EventDispatch` / `RunMicrotasks` (WASM startup + hydration chain), not script parse. The summary also caught `kinetic.js` at 100ms EvaluateScript on mobile, which became the minification target.

## v0.17.11

Small but load-bearing fix in `perf/driver.go`: `Driver.Evaluate` now awaits Promise return values via `chromedp.Evaluate` + `runtime.EvaluateParams.WithAwaitPromise(true)`.

Previously any `(async () => { ... })()` expression in REPL eval or query helper code returned a pending Promise that JSON-serialized to `{}`, making sleep-based inspection useless. After the fix, REPL users can write:

```
eval (async () => { await new Promise(r=>setTimeout(r,4000)); return {adapter: !!await navigator.gpu.requestAdapter()}; })()
```

and actually get back the resolved value. Added `github.com/chromedp/cdproto` as a direct dependency (it was indirect before).

## v0.17.10

Filled a gap in the `scene3d-render` performance instrumentation: the WebGPU renderer was missing the `performance.mark` / `measure` pairs that the WebGL renderer has had since the bench overlay shipped.

Without the marks, `gosx perf` reported zero `Scene3D` frame stats on any page that actually ran on the WebGPU backend — the `sceneObserver` in `instrument.js` never saw any `scene3d-render` measures. `client/js/bootstrap-src/16a-scene-webgpu.js::render` now brackets the render body with the same opt-in mark pair, gated on `window.__gosx_scene3d_perf`:

```js
var perfEnabled = typeof window !== "undefined" && window.__gosx_scene3d_perf === true;
if (perfEnabled) performance.mark("scene3d-render-start");
// ... render body ...
if (perfEnabled) {
  performance.mark("scene3d-render-end");
  performance.measure("scene3d-render", "scene3d-render-start", "scene3d-render-end");
  performance.clearMarks("scene3d-render-start");
  performance.clearMarks("scene3d-render-end");
}
```

Early returns (no bundle data, zero-sized canvas) are now positioned before the `perfEnabled` check so they don't leave stale start marks around.

## v0.17.9

Extended runtime instrumentation pass — closes out the "batteries-included browser profiler" story with Core Web Vitals, long-task detection, GoSX runtime throughput counters, GPU tier introspection, and a network resource waterfall. The single biggest addition to `gosx perf` since v0.17.0.

### Core Web Vitals

Three `PerformanceObserver` subscriptions in `instrument.js` for the standard web-vitals triad:

- **Largest Contentful Paint** (`PerformanceObserver({type: "largest-contentful-paint"})`) — uses the latest entry since LCP can update multiple times. Rated good (<2500ms) / needs improvement (2500-4000ms) / poor (>4000ms) in the report.
- **Cumulative Layout Shift** (`{type: "layout-shift"}`) — accumulates non-user-input shifts. Rated <0.1 / 0.1-0.25 / >0.25.
- **First Input Delay** (`{type: "first-input"}`) — uses `processingStart - startTime`. Rated <100ms / 100-300ms / >300ms.

All three land in `PageReport` and print in a new `Core Web Vitals` section with the good/needs-improvement/poor rating annotation.

### Main-thread blocking

PerformanceObserver on `{type: "longtask"}` (the single most valuable signal for scroll jank diagnosis). Any main-thread task over 50ms is captured with `{name, duration, startTime}`. The report surfaces:

- Long task count
- Long task total (summed duration)
- **Total Blocking Time** — `sum(max(0, duration - 50))` over all long tasks, matching Lighthouse's TBT definition
- Top 5 longest tasks with their names and offsets

### Runtime throughput counters

Object.defineProperty traps on `__gosx_set_shared_signal` and `__gosx_get_shared_signal` count per-dispatch signal writes/reads, so a slow dispatch can be diagnosed as signal-bound (too many writes) or reconcile-bound (too many DOM diffs). Hub message counters (`hubMessageCount`, `hubMessageBytes`, `hubSendCount`) extended to track byte totals in addition to event counts.

### GPU tier detection

`window.__gosx_perf_webgl_info()` reports which GPU backend the engine is actually using plus what the browser *could* provide:

```
  GPU Context
    Tier                    webgl2 (best available: webgpu)
    Version                 WebGL 2.0 (OpenGL ES 3.0 Chromium)
    Vendor                  Google Inc. (Google)
    Renderer                ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device...))
    Max texture size        8192
    Extensions              29 extensions
    Browser supports        WebGPU, WebGL2, WebGL1
```

Reads `UNMASKED_VENDOR_WEBGL` / `UNMASKED_RENDERER_WEBGL` via `WEBGL_debug_renderer_info` when available. Checks `navigator.gpu`, `canvas.getContext("webgl2")`, and `canvas.getContext("webgl")` separately for a complete capability picture. If the tier actually in use differs from the best available, the report flags it (`webgl2 (best available: webgpu)` is a hint the engine is leaving capacity on the table).

The scene engine can opt-out of the auto-detection by setting `canvas.__gosx_scene_tier = "webgpu"` or `data-gosx-scene-tier="webgpu"` so the introspection doesn't need to probe the canvas itself.

### Network resource waterfall

New `PerformanceObserver({type: "resource"})` collects every resource timing entry. `gosx perf --waterfall` adds a `Resource Waterfall` section to the report showing per-resource transfer size, duration, start time, and connection type. Also tracks:

- `TotalBytesTransferred` — sum of `transferSize` across all resources
- `BlockingResourceMs` — duration of the longest render-blocking resource

Both surface in the default `Network` section; the waterfall flag is opt-in because the detail is verbose.

### Chrome launch flag

Added `--enable-unsafe-webgpu` to the chromedp allocator options so WebGPU probes can succeed on systems with a real GPU driver. Flag is harmless on WSL / headless CI where the driver isn't present — `requestAdapter()` just returns null as before — but enables WebGPU on real Chrome desktop for the newly-added tier detection.

## v0.17.8

Final scene3d split stabilization fix: remove a false `emit` export from the runtime API bridge.

`00-textlayout.js` was exporting `emit` as part of `window.__gosx_runtime_api`, but `emit` is actually a nested function inside `segmentBrowserWordRun` — not a top-level function in the IIFE scope. The export line captured `undefined`, which the scene3d chunk's prefix then destructured as `var emit = runtimeApi.emit || ...`. Harmless in isolation, but the fallback produced a `ReferenceError: emit is not defined` when the runtime crashed during the scene3d chunk evaluation phase on first load.

Fixed by removing `emit` from the runtime API export. Nothing in the scene3d chunk was actually using it — the false positive came from a grep-based extraction earlier in the split series.

## v0.17.7

Bridge the runtime API for scene3d chunk cross-IIFE access: introduces `window.__gosx_runtime_api` as the formal contract between the runtime bundle and the scene3d feature chunk. `00-textlayout.js` exports `setAttrValue`, `setStyleValue`, `gosxSubscribeSharedSignal`, `setSharedSignalValue`, `gosxTextLayoutRevision`, `normalizeTextLayoutOverflow`, `layoutBrowserText`, `applyTextLayoutPresentation`, and `onTextLayoutInvalidated` onto the namespace. The scene3d chunk's prefix (`26d-feature-scene3d-prefix.js`) destructures from it with fallbacks, so a missing runtime API degrades to a no-op rather than a hard reference error.

## v0.17.6

Corrected the Scene3D code split boundary after v0.17.5's partial re-enablement. The runtime bundle now includes file `10a-runtime-utils.js` (extracted from file 10), which contains the pure runtime utilities — `loadManifest`, `loadRuntime`, `fetchProgram`, `loadScriptTag`, `engineFrame`, `cancelEngineFrame`, `queueInputSignal`, `createInputProvider`, `capabilityList`, `sceneNumber`, `sceneBool`, `clearChildren`. These are the functions file 10's infrastructure needs without pulling in any scene-specific state.

The scene3d chunk contains the full file `10-runtime-scene-core.js` plus files 11-20 (scene math through scene mount). Files 11-20 depend heavily on symbols defined in file 10 (the `engineFactories` registry, `__gosx.engines` map, etc.), so the split point must be above file 10 — hence 10a carries just the standalone utilities and file 10 stays with the scene code.

## v0.17.5

Restore clean runtime sources and re-enable the Scene3D split after the v0.17.4 revert. The previous attempt left extra function declarations in the runtime bundle which caused "identifier already declared" errors when the scene3d chunk loaded on top. Reverted the runtime sources to a clean baseline (00 + 05 + 10a + 26) and re-ran the extraction so files 11-20 live exclusively in the scene3d chunk with no shadow declarations in the runtime.

## v0.17.4

Temporary revert of the Scene3D split on pages that use Scene3D engines: `usesSelectiveRuntimeBootstrap()` gains back a `!r.hasSceneEngines()` guard so scene3d pages fall back to the monolithic `bootstrap.js`. Runtime wasn't stable yet across the IIFE boundary and the revert bought time to fix the underlying issue — landed cleanly in v0.17.5 / v0.17.6 / v0.17.7 and the guard was removed in v0.17.9.

## v0.17.3

`<script defer>` instead of `<script async>` for the Scene3D feature chunk emit. The v0.17.1 version used `async` on the theory that the scene3d chunk was independent enough to run out of order, but scene3d's hydration depends on the main runtime bundle already being loaded. `defer` guarantees the parser-inserted script runs after the runtime and preserves document order, which was the right semantics all along.

## v0.17.2

`gosx build --prod` now copies `bootstrap-feature-scene3d.js` into the dist asset output. The v0.17.1 build generated the file via `client/js/build-bootstrap.mjs` but the prod asset-copy loop in `cmd/gosx/build.go` missed it, so deployments shipped a `<script src="...bootstrap-feature-scene3d.js">` tag referring to a 404 URL. Added the file to both the `manifest.Runtime.BootstrapFeatureScene3D` registration and the dist copy list.

## v0.17.1

**Scene3D bootstrap code splitting** — split the 894 KB monolithic `bootstrap.js` into a smaller `bootstrap-runtime.js` (blocking, ~185 KB) + `bootstrap-feature-scene3d.js` (async, ~640 KB) so pages that use Scene3D don't force users to parse the full runtime on the main thread.

The goal was to address reports of mobile Safari / Firefox scroll jank during page load: the main thread was pegged for 580+ ms parsing and executing the monolith before any user input could be processed. Splitting out the scene graph pipeline (files 11-20 of the bootstrap sources — scene math, geometry, materials, lighting, draw-plan, post-fx, WebGL/WebGPU renderers, compute, input, canvas, glTF, animations, mount) into a `<script defer>` chunk lets the main runtime load and hydrate islands while the scene3d chunk downloads and parses in the background.

Structural wiring:

- **`client/js/build-bootstrap.mjs`** now emits four bundles: `bootstrap.js` (monolith for pages without feature chunks), `bootstrap-lite.js`, `bootstrap-runtime.js` (runtime + islands + engines + hubs), and `bootstrap-feature-scene3d.js` (files 10–20, the scene graph pipeline).

- **`client/js/bootstrap-src/26d-feature-scene3d-prefix.js` / `...-suffix.js`** (new) wrap the scene3d chunk as its own IIFE. The prefix declares the symbols the IIFE needs from the runtime's scope (file 00's text layout state, file 10's registries).

- **`client/js/bootstrap-src/10-runtime-scene-core.js`** exposes scene utilities on `window.__gosx_scene3d_api` for future cross-IIFE access — the foundation the v0.17.16 WebGPU split builds on.

- **`island/island.go::RenderEntrypoints`** emits a `<script defer data-gosx-script="feature-scene3d" src="...">` tag right after the main bootstrap tag on any page that has a Scene3D engine. Pages without scene engines get nothing extra.

- **`island/island.go::usesSelectiveRuntimeBootstrap`** decides whether to emit the selective runtime or fall back to the monolith based on feature chunk presence + manifest state.

- **`buildmanifest/manifest.go`** extends `RuntimeAssets` with `BootstrapRuntime`, `BootstrapFeatureIslands`, `BootstrapFeatureEngines`, `BootstrapFeatureHubs`, and `BootstrapFeatureScene3D` fields; `cmd/gosx/build.go` hashes each file into the manifest and copies them to the dist runtime dir.

This release was the first of several — v0.17.2 through v0.17.8 all stabilized different corners of the split (asset copy, script attrs, IIFE scope boundaries, cross-chunk APIs). v0.17.9 finalized the split; v0.17.16 added a second-pass sub-feature for the WebGPU renderer.

## v0.17.0

Birth of **`gosx perf`** and **`gosx repl`** — a batteries-included, Go-native browser profiler and interactive runtime explorer shipped as subcommands of the main `gosx` CLI. The motivating need: existing browser instrumentation stories (Superpowers Chrome MCP, manual DevTools, Puppeteer wrappers) were awkward for testing GoSX-specific runtime behavior and didn't integrate with `.dmj` test files the rest of the framework uses for SSR benchmarks.

### Architecture

All new code lives under `perf/` as a standalone Go package, plus three CLI entry points in `cmd/gosx/`:

- **`perf.Driver`** — chromedp wrapper that manages Chrome allocator + context lifecycle, `Navigate`, `WaitReady`, `Evaluate`, and `Close`. Driver launches headless Chrome (or headed via `WithHeadless(false)`) via `chromedp.NewExecAllocator` + `chromedp.NewContext` with a configurable overall timeout.
- **`perf.FindChrome`** — cross-platform Chrome binary discovery that checks standard install locations on Linux/Mac/Windows plus the `CHROME_PATH` env override. Returns the first working binary or an error with diagnostic context.
- **`perf/instrument.js` + `perf.InjectDriver(d)`** — GoSX-aware instrumentation script injected via `Page.addScriptToEvaluateOnNewDocument` before any page scripts run. Installs Object.defineProperty traps on `__gosx_runtime_ready`, `__gosx_hydrate`, `__gosx_action`, and `__gosx_hydrate_engine` to bracket each call with `performance.mark` + `measure`. Separately listens for `gosx:ready` and `scene3d-render` PerformanceObserver entries, and wraps `WebSocket.prototype.onmessage` / `send` to count hub messages.
- **`perf.QueryPerformanceMeasures` / `QueryNavigationTiming` / `QueryHeapSize` / `QuerySceneFrames` / `QueryIslandHydrations` / `QueryDispatchLog` / `QueryHubMessages`** — typed CDP query helpers in `perf/query.go` that return structured `[]PerfEntry` slices for each kind of captured data.
- **`perf.Report`, `perf.PageReport`, `perf.SceneMetric`, `perf.IslandMetric`, `perf.InteractionMetric`, `perf.FrameStats`** — the metric data model (`perf/metrics.go`). `Report` holds multi-page scenarios with an embedded `PageReport` for single-page backward compat. `FrameStats` precomputes p50/p95/p99/max/mean from a frame-time slice.
- **`perf.CollectPageReport(d, url)`** — orchestrates all the query helpers into a single `PageReport` for the currently loaded page. Conditionally populates `Scene` metrics when `__gosx_perf.firstFrame` is set.
- **`perf.FormatTable(r)` / `FormatJSON(r)`** — output formatters. Table formatter is the default, JSON is opt-in via `--json`.
- **`perf.Interaction`, `perf.Scroll`, `perf.Click`, `perf.Type`** — user-interaction primitives that drive DOM via CDP.
- **`perf.Scenario` / `perf.RunScenario(s)`** — the top-level profiling session runner. Takes URLs, frame sample count, interaction list, timeout, and headless flag; returns a `*Report`. Orchestrates driver launch, instrumentation inject, per-URL navigate+collect, post-navigation frame wait, per-interaction dispatch measurement, and driver close.
- **`perf.Assertion` / `ParseAssertion` / `EvalAssertions`** — metric assertion engine. Assertions are string expressions like `dcl < 500` or `scene.p95 < 16` that the runner evaluates against a populated `Report`. Failed assertions produce human-readable error messages and exit the CLI with non-zero status — the foundation for CI gating.
- **`perf.Recorder` + `StartRecording` / `Stop`** — video recording via CDP `Page.startScreencast` / `stopScreencast`. Captures base64 frames, writes an MJPEG-ish sequence via ffmpeg or raw screenshots to a directory. Enabled via `--record <path>`.
- **`perf.RunREPL(d, url)`** — interactive command-line console for driving a live browser. Commands: `help`, `islands`, `engines`, `signals`, `dispatch <id> <handler>`, `scene`, `profile`, `scroll <px>`, `click <sel>`, `type <sel>:<text>`, `navigate <url>`, `record <path>`, `perf`, `eval <js>`, `heap`, `exit`. The `eval` command evaluates arbitrary JS against the page context — the killer feature for exploring GoSX's runtime internals without DevTools.
- **`perftest.GoSXPerf`** — a `testing.T`-integrated wrapper (`perf/perftest/perftest.go`) that `.dmj` files can call from a Go-compiled test. Wraps `RunScenario` and exposes the resulting report through a fluent API (`TTFBMs`, `LCPMs`, `SceneFrameBudget`, etc.). `.dmj` files can now mix SSR benchmarks with browser-side assertions against a real Chromium runtime.

### `cmd/gosx/perf.go` / `cmd/gosx/repl.go`

`gosx perf <url>` parses flags (`--frames`, `--click`, `--scroll`, `--type`, `--json`, `--timeout`, `--headless`, `--record`, `--assert`), builds a `perf.Scenario`, runs it, and prints the report. Multi-URL scenarios run sequentially against the same driver. `--assert` is repeatable and CI-gates on failure.

`gosx repl <url>` launches a browser in non-headless mode, injects the driver, navigates, waits for ready, and drops into `RunREPL`. Default URL is `http://localhost:3000` when invoked without an argument or with `--dev`.

### Dependencies added

`github.com/chromedp/chromedp` and `github.com/chromedp/cdproto` as direct deps. Goes into `go.mod` with the `@v0.15.1` pin for chromedp and the then-current pin for cdproto. The chromedp choice was deliberate: Go-native, no Node.js runtime, no puppeteer/playwright wrapper, integrates cleanly with the existing `testing.T` flow.

### Other optimization wins in the v0.17.0 batch

Two bundled allocation improvements landed in the same release:

- **`client/vm` resolveElementAttrs** — single-allocation rewrite, plus the first set of island behavior benchmarks in `.dmj` form (`client/vm/bench.dmj`, `island/bench.dmj`). Cut SSR attr allocation further on top of v0.16.6's 35→14 work.
- **`island/program` decodeStringTable** — eliminated the intermediate `[]byte` allocation per entry in the binary program format decoder. Strings are now sliced directly out of the caller's backing buffer.
- **`island` + `route` SSR attr aliasing** — `renderResolvedAttrs` returns `node.Attrs` directly when a node has no events, skipping a copy in the no-event case. Also fixed a nested-router bench that was inadvertently measuring the 404 path due to a mismatched child-pattern prefix; dropped alloc count from 46 → 18 once the route actually matched.

## v0.16.6

Sixth performance pass across five packages: `client/vm` (island runtime VM), `scene` (residual SceneIR allocs), `markdown` (builder-based render), `client/enginevm` (material key hashing), and `island` (SSR resolved-node renderer).

### `client/vm` — island dispatch cut 35 → 14 allocs (-60%)

The `client/vm` package evaluates island expressions and reconciles DOM trees on the server — every user interaction on a GoSX island (click, input, change) runs through it. Baselined via a new `client/vm/bench.dmj` against the `CounterProgram` fixture, then attacked from five angles:

1. **`parseEventData` shortcut for empty event payloads.** The vast majority of handler dispatches come with `"{}"` or `""` as the event data. Skipping `json.Unmarshal` on those saves a `reflect.MakeMapWithSize` plus `json.decodeState` setup per dispatch.

2. **`appendNodeRefs` append-into-slice pattern.** The old `resolveNodeRefs` returned `[]int{idx}` per non-fragment node and callers appended with `append(prev, refs...)`. Every resolved node paid a single-element slice allocation. The new `appendNodeRefs(tree, out, nodeID) []int` appends directly into the caller's buffer.

3. **Lazy-allocate `resolveElementAttrs` output slices.** Container elements like `<div>` holding interpolated text were paying two guaranteed `make()` calls per resolve. Now lazy-init both `resolved` and `events` on first use. Also fused with `materializeDOMAttrs` into a single walk so elements with zero events simply alias the resolved slice as `domAttrs` with no copy.

4. **Pre-size `tree.Nodes` in `EvalTree`.** The resolved tree's node slice grew via append from empty, doubling 3-4× for a typical island. Pre-sizing to `len(program.Nodes)` eliminates the cascade.

5. **`strconv` for `Value.String` scalar paths.** `fmt.Sprintf("%d", int)` replaced with `strconv.FormatInt`. Int values (counter values, array indices — by far the most common case) drop from 30 ns / 1 alloc to **2 ns / 0 allocs**. Same treatment for `childPath` in reconcile.go which runs per reconcile-node.

Bench results (`./client/vm`, `CounterProgram` fixture):

| benchmark | before | after |
|---|---|---|
| `ResolveInitialTreeCounter` | 43 allocs, 1967 ns | **29 allocs, 1363 ns** |
| `ResolveInitialTreeForm` | 74 allocs, 3528 ns | **42 allocs, 2492 ns** |
| `DispatchIncrementCounter` | 35 allocs, 1906 ns | **14 allocs, 1066 ns** |
| `ReconcileCounterAfterSet` | 27 allocs, 1299 ns | **13 allocs, 717 ns** |
| `ValueIntToString` | 30.9 ns, 1 alloc | **2.0 ns, 0 allocs** |

### `scene` — SceneIR 95 → 34 allocs (-64%)

Two fixes on the residual `PropsSceneIr` hot path left over from v0.16.5:

1. **`intString` replaced with `strconv.Itoa`.** The hand-rolled digit builder allocated a fresh `[]byte` per iteration via `append([]byte{digit}, digits...)`. `strconv.Itoa` uses a stack-allocated 20-byte scratch buffer and returns a single string with zero heap allocations for non-negative values. This function is called from every `scene-object-N` / `scene-points-N` / `scene-label-N` / `scene-light-N` auto-ID generator, so it was on a hot loop per scene.

2. **Pre-size `graphLowerer.{objects, lights, anchors}`** to `len(g.Nodes)`. The lowerer started with nil slices and grew via append.

| benchmark | before | after |
|---|---|---|
| `PropsSceneIr` | 95 allocs, 11864 ns, 48 KB | **34 allocs, 8014 ns, 28 KB** |
| `PropsMarshalJson` | 189 allocs | **128 allocs** |

### `markdown` — render cut 67–80% allocs via builder rewrite

`renderNode` used ~25 `fmt.Sprintf` calls, one per AST node type. Rewritten to write directly into a shared `*strings.Builder` via a new `renderNodeInto`. Internal recursion (`renderChildrenInto`, `renderTableInto`) passes the same builder through, so subtrees no longer allocate intermediate strings. Top-level `renderNode` retains its string-returning API by wrapping `renderNodeInto` for external callers.

| benchmark | before | after |
|---|---|---|
| `RenderShortDoc` | 49 allocs, 1660 ns | **16 allocs, 738 ns** |
| `RenderLongDoc` | 255 allocs, 11481 ns | **52 allocs, 4680 ns** |

(Parse is still ~22k allocs for a short doc; that's a separate rewrite for another pass.)

### `client/enginevm` — `renderMaterialKey` / `sceneRGBAString`

`renderMaterialKey` builds an 8-field composite cache key for every material profile during Scene3D engine dispatch, and `sceneRGBAString` stringifies scene stroke/fill colors. Both used `fmt.Sprintf`; both now use `strings.Builder` + `strconv` directly.

### `island` — SSR resolved-node renderer

`renderResolvedNode` is the server-side HTML path for island subtrees. Rewritten to write into a shared builder via `renderResolvedNodeInto`, matching the `markdown` and `client/vm` patterns. Per-attribute `fmt.Sprintf` replaced with direct `WriteByte`/`WriteString` calls. `childProgramPath` gets the same `strconv.Itoa` + concat treatment as the `client/vm` version, and `hydrate.EventSlot` field construction switches from `fmt.Sprintf` to string concatenation (Go lowers multi-string `+` to a single `runtime.concatstring3/4` call).

## v0.16.5

Two independent fixes: a large-scale allocation win in the Scene3D JSON marshal path, and a cluster of browser-specific scroll jank issues on Firefox and iOS Safari.

### `scene.Props.MarshalJSON` — **1020 → 189 allocations (-81%)**

`Props.MarshalJSON` used to build a `map[string]any` tree via `sceneIR.legacyProps()` — roughly 900 interface-boxing allocations per scene marshal across every object/model/light/etc. numeric setter, plus nested `map[string]any` allocations for every sub-entity in the scene.

Every IR type in the scene package (`ObjectIR`, `ModelIR`, `PointsIR`, `InstancedMeshIR`, `ComputeParticlesIR`, `AnimationClipIR`, `LabelIR`, `SpriteIR`, `LightIR`, `EnvironmentIR`) already has proper `json` tags on every field. So reflection-based `json.Marshal(sceneIR)` produces the same wire shape directly — no map tree required.

`Props.MarshalJSON` now:

1. Builds the small base-props map (`width`/`height`/`camera`/`compression`/`capabilities` — too conditional to express via static struct tags)
2. Marshals `SceneIR` directly via `json.Marshal(sceneIR)`
3. Wires the result in as a `json.RawMessage` under the `"scene"` key

Two shape-preserving details required:

- **`ObjectIR.MarshalJSON`** uses a `type alias` shadow trick to override its `Points` field with a `[]linePointWire` — a `Vector3` variant that always emits `x`/`y`/`z` even when zero. The legacy map-based path always emitted all three coordinates, so `Vec3(0,2,0)` rendered as `{"x":0,"y":2,"z":0}`; `Vector3`'s default `omitempty` tag would silently drop the zeroes and give `{"y":2}` instead. Preserving the legacy shape avoids breaking any JS consumer that reads three coordinates unconditionally.

- **Each `PostEffectIR` concrete type** (`TonemapIR`, `BloomIR`, `VignetteIR`, `ColorGradeIR`) now implements `json.Marshaler` directly. Needed because these structs have unnamed fields — the custom marshalers emit the same `{kind, ...}` shape `legacyProps` used to build.

Two new tests pin the wire shape:

- `scene/marshal_golden_test.go` captures the canonicalized bytes of `Props.MarshalJSON` for the `benchMixedScene` fixture into `testdata/props_marshal_golden.json`. Byte-for-byte reference for future refactors.
- `scene/marshal_direct_test.go` verifies that `json.Marshal(sceneIR)` and `json.Marshal(sceneIR.legacyProps())` produce semantically equal JSON — the load-bearing invariant for the new fast path.

Benchmark (`./scene`, 20-mesh mixed fixture with post-FX and lights):

| benchmark | before | after |
|---|---|---|
| `PropsMarshalJson` | 66411 ns, 108383 B, **1020 allocs** | 71230 ns, 85088 B, **189 allocs** |

Time is ~7% slower because reflection-based marshaling is a bit more expensive per field than the map walker, but the 831 eliminated short-lived objects per scene marshal is a far bigger win for long-running servers under GC pressure.

### Firefox + iOS Safari scroll jank / stale canvas state

Three fixes addressing reports that scrolling a page containing a Scene3D canvas would lag on Firefox and iOS Safari, with the canvas sometimes showing a previous frame's content after the scroll had already stopped:

1. **Passive `visualViewport` listeners** (`client/js/bootstrap-src/05-document-env.js`). The document-environment observer registered `resize` and `scroll` handlers on `visualViewport` without `{ passive: true }`. iOS Safari treats any non-passive touch-path listener as potentially `preventDefault`-ing and blocks the scroll thread until the handler completes, which stacks frame drops during rubber-band scrolls. Same applies to the `window` `resize`/`orientationchange`/`pageshow` listeners — all got the passive flag.

2. **Passive IME keyboard-height listener** (`client/js/bootstrap-src/10-runtime-scene-core.js`). The `visualViewport` resize handler that queues the `$input.keyboard_height` signal also ran as non-passive. The handler only writes a signal, so it's safe to mark passive.

3. **Defer forced-sync layout into RAF** (`client/js/bootstrap-src/20-scene-mount.js`). **This was the biggest root cause.** `scheduleRender()` called `sceneViewportFromMount()` and `applySceneViewport()` synchronously on every scroll event. Both read `mount.getBoundingClientRect()` and `canvas.getBoundingClientRect()` — and `applySceneViewport` does a _second_ pair of reads after writing `canvas.width` / `canvas.height` for the label-layer positioning. That's two forced synchronous layouts per scroll event.

   Firefox coalesces scroll events at roughly 30Hz during active touch-scroll, so the forced layouts stacked up and the browser had to reflow mid-scroll — visible as jank and a frame of stale canvas content after the scroll stopped. iOS Safari exhibited the same symptom for the same reason.

   Moved both viewport calls inside the `engineFrame()` callback. Inside RAF the browser is already in a read phase (style + layout already resolved), so rect reads are cheap and the subsequent canvas writes batch naturally into the following compositor pass. The existing `scheduledRenderHandle` coalescing still dedupes multiple scroll events into a single RAF.

Bootstrap bundles (`bootstrap.js`, `bootstrap-lite.js`, `bootstrap-runtime.js`) rebuilt via `client/js/build-bootstrap.mjs`.

## v0.16.4

Performance patch focused on `gosx.RenderHTML` — the single function every page render in the framework passes through — plus smaller wins in `hub`, `server/cache.go`, and `server.nextRequestID`.

### `RenderHTML` — single-allocation rendering

Three changes in `node.go`:

1. **Pre-grow the output `strings.Builder`.** Added an `estimateRenderSize` walker that sums tag, attribute, and text bytes for a rough forecast of the final HTML size. Pre-growing with that estimate eliminates the 3-5 internal `bytes` doublings `strings.Builder` would otherwise perform during a typical page render. The forecast can under-shoot slightly (HTML escape expansion isn't counted) — that's fine because the Builder still grows on demand.

2. **`El()` pre-sizes its children slice** to `len(args)`. The previous implementation appended one child at a time starting from a nil slice, forcing two or three doublings for any element with more than a handful of children.

3. **`El()` aliases the first `AttrList` directly** into `n.attrs` instead of copying entries one by one. `Attrs()` builds a fresh `AttrList` per call so there's no sharing concern.

4. **`Attrs()` pre-sizes its result slice** to `len(pairs)`.

The cumulative effect brings every `RenderHTML` call to **1 allocation** — the Builder's underlying byte slice — regardless of tree depth:

| benchmark | before | after |
|---|---|---|
| `RenderHtmlSimple` | 37 ns, 24 B, 2 allocs | **33 ns, 16 B, 1 alloc** |
| `RenderHtmlWithAttrs` | 279 ns, 504 B, 6 allocs | **189 ns, 192 B, 1 alloc** |
| `RenderHtmlNested` | 1156 ns, 1912 B, 8 allocs | **770 ns, 576 B, 1 alloc** |

The single remaining allocation is the Builder's backing array, which is unavoidable without a pool — and any pool would need to copy the output out, putting the allocation right back.

### Cascade wins downstream

Every package that calls `RenderHTML` picks up the improvement for free. Re-running the server and route benches shows:

| benchmark | before v0.16.4 | after v0.16.4 |
|---|---|---|
| `RenderDocumentSimple` | 11 allocs | **6 allocs** (-45%) |
| `RenderDocumentComplex` | 17 allocs | **6 allocs** (-65%) |
| `WriteHtmlSimple` | 14 allocs | **10 allocs** |
| `WriteHtmlComplex` | 18 allocs | **10 allocs** (-44%) |
| `RouterServeStatic` | 18 allocs | **16 allocs** |
| `RouterServeParam` | 26 allocs | **23 allocs** |
| `RouterServeNestedLayouts` | 54 allocs | **46 allocs** (-15%) |

### Smaller per-request helpers

- **`server.nextRequestID`** — the requestID middleware stamps every request with a `gosx-<nanos>-<seq>` string. The previous `fmt.Sprintf("gosx-%d-%d", …)` allocated a format-state scratch buffer per call. Replaced with a `strings.Builder` + two `strconv.Format*` calls.
- **`server/cache.go` auto-ETag** — same treatment: `fmt.Sprintf(W/"gosx-%s", hex)` → direct string concatenation. Runs on every cacheable GET that auto-derives an ETag.
- **`hub.Broadcast` / `hub.Send`** — the previous code called `json.Marshal` twice per send: once via `mustMarshal(data)` returning a `json.RawMessage`, then again on the wrapping `Message` envelope. Plus the `RawMessage` field assignment boxed an interface wrapper. Consolidated into a single `encodeMessage` helper that builds the wire format into one pre-sized byte buffer.

## v0.16.3

Server hot-path performance patch covering four packages: `island/program` (the binary IslandProgram wire format), `ir` (lowering and expression parsing), `server` (page rendering / write), and `route` (request dispatch). Every benchmarked path is faster, and per-request allocation pressure on real page renders is meaningfully lower.

### `island/program` — binary encode 55% faster, decode allocs cut by 87%

`EncodeBinary` was using `binary.Write(&buf, byteOrder, x)` per field, which boxes each integer into `interface{}` and walks the reflect-based path on every call. For a counter-sized program that came out to **149 allocations** per encode.

Replaced with direct `putUint16` / `WriteByte` helpers and back-patched section length prefixes in place — no more per-section `bytes.Buffer`. The decoder got the matching treatment: the io.Reader-based `binReader` was rewritten as an offset-indexed slice reader where sub-readers share the parent's backing buffer instead of copying section bytes.

| benchmark | before | after |
|---|---|---|
| `EncodeBinaryCounter` | 3068 ns, 149 allocs | **1764 ns, 11 allocs** |
| `EncodeBinaryForm` | 6962 ns, 287 allocs | **4322 ns, 16 allocs** |
| `DecodeBinaryCounter` | ~218 allocs | **807 ns, 29 allocs** |

### `ir` — Lower 53–73% fewer allocations on counter/form fixtures

Two big wins in the lowerer:

1. **`lowerer.text(n)` substrings instead of allocating.** The old version did `string(l.src[a:b])` per call, which forces a fresh byte allocation + copy every time the lowerer reads source text from a tree-sitter node — easily hundreds of times per island. Added a `srcStr string` field initialized once at the top of `Lower()`, and `text()` now slices into that. Go strings share their backing storage so each call is a 16-byte slice header copy with zero heap traffic.

2. **`precedingCommentLines` walks the source backwards** instead of building a full prefix string and `strings.Split`-ing every line of every previous declaration. Returns zero allocations when no comments precede the node.

Plus: pre-sized `extractAttrs` / `extractChildren` to the parent's child count, and pre-sized the expression lexer's token buffer to roughly `len(source)/3`. Single-character tokens reuse a package-level `[256]string` table to avoid `string(byte)` per call.

| benchmark | before | after |
|---|---|---|
| `LowerCounter` | 47 allocs | **22 allocs** (-53%) |
| `LowerForm` | 147 allocs | **39 allocs** (-73%) |
| `ParseExprComplex` | 21 allocs | **12 allocs** (-43%) |
| `ParseExprSimple` | 8 allocs | **5 allocs** |

### `server` — RenderDocument 34% faster, 45% fewer allocations

`renderDocumentWithContext`, `renderDocumentAttrValues`, and `renderDeferredChunk` were all using `fmt.Fprintf` / `fmt.Sprintf` per attribute or per chunk. Each call boxes both arguments and walks the format string.

Replaced with direct `strings.Builder.WriteString` / `WriteByte` writes, pre-sizing the builder via `Grow()` based on the actual lengths of the dynamic chunks (title, head HTML, body HTML, attrs). And `fmt.Fprint(w, html)` for streaming the response was replaced with `io.WriteString(w, html)` to skip the interface boxing path.

`NewPageState()` was eagerly allocating four things on every request: the headers map, the deferred-fragment registry, and the cache state struct — none of which most short responses ever touch. Switched to lazy initialization: `Header()`, `DeferredRegistry()`, and `CacheState()` create their fields on first access. Same for `pageRouteHandler` / `apiRouteHandler` which were also calling `ctx.cache = NewCacheState()` redundantly.

| benchmark | before | after |
|---|---|---|
| `RenderDocumentSimple` | 799 ns, 20 allocs | **525 ns, 11 allocs** |
| `RenderDocumentComplex` | 3227 ns, 26 allocs | **2791 ns, 17 allocs** |
| `RenderDeferredChunk` | 341 ns | **258 ns** |

### `route` — pattern parsing hoisted out of the request closure

`buildHandler` was calling `extractParams(req, pattern)` per request, which itself called `patternParamNames(pattern)` — a string parser that walked the pattern looking for `{name}` segments. Pattern is captured by closure so the param-name slice is fully determined at registration time. Hoisted it out:

```go
paramNames := patternParamNames(pattern)
return func(w, req) {
    ctx.Params = extractParamsByNames(req, paramNames)
    ...
}
```

`extractParamsByNames` now also returns `nil` (instead of an empty map) for routes that have no parameters at all — reads from a nil string map return the zero value, so handlers calling `ctx.Param("x")` don't notice the difference and we save the empty-map allocation on every parameterless route. Same for `newRouteContext`'s `Params` field.

| benchmark | before | after |
|---|---|---|
| `RouterServeStatic` | 963 ns, 20 allocs | **795 ns, 18 allocs** |
| `RouterServeParam` | 1486 ns, 27 allocs | **1218 ns, 26 allocs** |
| `RouterServeNestedLayouts` | 2400 ns, 55 allocs | **2225 ns, 54 allocs** |

### Benchmark coverage

Four new danmuji bench files document the hot paths and double as a regression guard:

- `island/program/bench.dmj` — binary encode/decode (counter, form), JSON encode (counter)
- `ir/bench.dmj` — Lower (counter, form), LowerIsland, ParseExpr (simple, complex)
- `server/bench.dmj` — renderDocument (simple, complex), WriteHTML (simple, complex), renderDeferredChunk
- `route/bench.dmj` — router serve (static, param, nested layouts), patternParamNames

## v0.16.2

Server-side performance patch focused on two Go hot paths that every request touches: Scene3D IR marshaling and HTML attribute rendering.

### HTML attribute rendering — **55% faster per-attribute**, 84% fewer allocations

`renderAttrHTML` in `node.go` was calling `fmt.Fprintf` per attribute, which boxes the two string arguments into `interface{}` values (2 allocs per call) plus allocates a format-state scratch buffer (1-2 more allocs). For a typical server page render with hundreds of attributes that was thousands of avoidable allocations per request.

Replaced with direct `b.WriteByte` / `b.WriteString` calls — the attribute format is fixed (` name="value"`) so there's no need for `fmt`'s dynamic format parsing.

Benchmarks on the new `gosx/node_bench.dmj` suite (20-mesh mixed scene):

| benchmark | before | after |
|---|---|---|
| `RenderHtmlSimple` | 50 ns, 56 B, 3 allocs | 37 ns, 24 B, 2 allocs |
| `RenderHtmlWithAttrs` | 614 ns, 816 B, 18 allocs | **279 ns, 504 B, 6 allocs** |
| `RenderHtmlNested` | 2115 ns, 2602 B, 50 allocs | **935 ns, 1912 B, 8 allocs** |

The nested page-subtree benchmark went from 50 allocations to 8 — every server page render gets ~2× faster on the HTML marshal phase. This is a universal win: it affects ALL pages, not just Scene3D.

### Scene3D IR marshaling — **27% faster**, 15% fewer allocations

`scene.Props.SceneIR()` used to allocate a `map[string]any` per mesh for geometry props and a second map per mesh for material props, only to immediately read those maps back into typed fields on `ObjectIR` via `applyGeometryProps` / `applyMaterialProps`. Pure waste — the typed data was already in hand.

Replaced with `applyGeometryToObjectIR` and `applyMaterialToObjectIR` helpers that type-switch over the concrete `Geometry` / `Material` types and set `ObjectIR` fields directly. Also dropped the defensive slice copies at the end of `Graph.SceneIR()` since the result is consumed immediately by `Props.SceneIR → legacyProps → MarshalJSON` with no mutation in between.

Additionally:
- `SceneIR.legacyProps()` now pre-sizes its output map to `make(map[string]any, 16)` instead of the default literal capacity, skipping 1-2 bucket grows per call.
- Transition and environment struct tags switched from `omitempty` (which doesn't work on nested struct fields) to Go 1.24's `omitzero` tag, backed by exported `IsZero()` methods. Pure correctness prep for a future direct-struct-marshal refactor — no behavior change in the current path.

Benchmarks (20-mesh mixed scene fixture):

| benchmark | before | after |
|---|---|---|
| `PropsSceneIR` | 21741 ns, 80 KB, 292 allocs | **9215 ns, 48 KB, 95 allocs** |
| `PropsLegacyProps` | 36918 ns, 109 KB, 665 allocs | 22221 ns, 78 KB, 439 allocs |
| `PropsMarshalJson` | 102535 ns, 142 KB, 1308 allocs | **65040 ns, 108 KB, 1020 allocs** |

`Props.SceneIR()` is 2.4× faster and allocates 67% fewer objects. The full `MarshalJSON` wire-encoding path is 37% faster end-to-end. A server rendering Scene3D pages at ~100 req/s saves ~3.7 ms of CPU per second on scene marshaling alone.

### Benchmark harness moved to danmuji

New benchmark suites in `node_bench.dmj`, `scene/bench.dmj`, and `signal/bench.dmj` authored in [danmuji](https://github.com/odvcencio/danmuji) `.dmj` format. Danmuji's `benchmark "name" { setup { … } measure { … } report_allocs }` blocks compile to plain `testing.B` benchmarks via `danmuji build`, so `go test -bench=.` runs them natively with no extra runner involved. The `.dmj` form is just a cleaner way to express setup + measure blocks without the boilerplate.

Signal benchmark coverage confirms `Signal.Set` / `Signal.Get` remain zero-allocation thanks to Go's escape analysis stack-allocating the per-call subscriber scratch slice.

## v0.16.1

Patch release following v0.16.0 with additional per-frame allocation eliminations caught in a second round of the perf sweep, plus the removal of two stray debug `console.log` statements that were shipping in production code paths.

### Performance

- **`sceneProjectPoint`** inlines the camera normalization, local transform, and inverse rotation. Previously allocated 5 intermediate objects per call (normalized camera ×2, local point arg, inverse-rotate result, final projected point). Now uses the out-param form of `sceneRenderCamera` with a module-level scratch and returns exactly 1 fresh object.
- **`sceneBoundsDepthMetrics`** replaces the `sceneBoundsCorners` + `sceneWorldPointDepth × 8` chain (16 allocations per call) with an inlined 8-corner bit-coded loop that reads `bounds.{min,max}{X,Y,Z}` directly and inlines the inverse-rotate math for the Z component only. Zero allocations in the corner loop.
- **`sceneWorldObjectDepth`** replaces the per-vertex `{x,y,z}` object + `sceneWorldPointDepth` chain (4+ allocations per vertex) with an inline camera-local Z computation using a module-level camera scratch. For a 1000-vertex mesh at 60fps that's 240k allocations per second eliminated.
- **`scenePlaneSurfaceCorners`** uses a module-level 4-element scratch array instead of allocating 4 fresh corner objects via the old `translateScenePoint` wrapper.
- **`translateScenePoint` allocating wrapper removed** — every call site now uses `translateScenePointInto` with hoisted scratches.
- **`sceneMaterialShaderData`** fast path returns the cached shaderData reference directly instead of element-by-element copying through `sceneNumber`. Callers verified read-only.
- **Stray `console.log` debug prints removed** from `appendSceneObjectToBundle` and the scene WebGL renderer wrapper — both ran every frame with `JSON.stringify` side effects and were pure log-spam.

The `/demos/scene3d-bench` composite "simulated frame" benchmark holds at ~2.2µs per frame with zero JS-side allocations on the steady-state path.

## v0.16.0

### Scene3D Thick Lines

**`scene.LinesGeometry.Width float64`**: Per-mesh line stroke width in CSS pixels. Zero (the default) keeps the legacy hairline rendering for backwards compatibility. Non-zero values activate the new thick-line draw path.

**WebGL thick-line pipeline**: a dedicated screen-space quad expansion shader built alongside the legacy `gl.LINES` path. Each segment `(A, B)` expands to 4 vertices (2 triangles) in the vertex shader with per-vertex offset perpendicular to the projected line direction. `gl.lineWidth()` is hairline-only on most WebGL drivers, so this is the only way to get configurable line thickness that works across hardware. Matches the projection math of the legacy renderer so thick lines align with existing geometry.

**Per-pass blend state**: the thick-line draw path honors the draw plan's opaque / alpha / additive pass separation. Each scene object's render pass is recorded in `bundle.worldLinePasses` at build time; the expansion function writes per-pass index ranges so the draw path issues up to three `drawElements` calls with the correct blend + depth state. Additive thick lines (e.g., glowing lightning) now composite correctly instead of rendering as alpha.

**`scene.Bloom.Scale` WebGPU parity**: the WebGPU backend now honors `Bloom.Scale` at parity with WebGL via a lazy ping-pong resize inside the bloom draw case.

**Canvas 2D fallback**: the world-projected canvas renderer reads per-segment width from a parallel `bundle.worldLineWidths` array instead of hardcoding 1.8px.

### Scene3D Render Path Performance

A sweep of the per-frame JS hot path. Validated end-to-end by a new microbenchmark harness (`client/js/runtime.bench.js`) and a live browser overlay at `/demos/scene3d-bench`.

- **Thick-line pooled scratch**: `resources.thickLineScratch` replaces the 8 fresh typed-array allocations per thick-line frame. Geometric growth (2× on miss), never shrinks, subarray-bounded uploads so small workloads don't push GPU buffers beyond their used slice.
- **`buildPBRDrawList` scratch arrays**: the PBR draw-list builder now reuses renderer-scoped arrays instead of allocating three plain arrays plus a result object every frame. Three call sites × 60 fps × 4 allocs/call = 720 allocs/sec eliminated.
- **Duplicate `sceneRenderCamera` call removed** from `applySceneWebGLUniforms` — it was resolving the same camera object twice per frame for no reason.
- **`sceneRenderCamera` out-param form**: the function now accepts an optional `out` scratch the caller owns. The PBR renderer uses it to mutate its own `_frameCam` in place instead of allocating a fresh result every frame. Backwards compatible — omit the out param to preserve legacy allocation behavior.
- **`translateScenePointInto` with hoisted scratches**: the alloc-free core of the scene-space transform now lives in `translateScenePointInto(out, px, py, pz, object, t)` with inlined rotation and motion math (no `sceneRotatePoint` or `sceneMotionOffset` intermediates). Two hot call sites — the line-geometry loop in `appendSceneObjectToBundle` and the triangle mesh loop in `appendSceneMeshObjectToBundle` — were restructured to use module-level scratches hoisted above their outer loops. Previously each allocated 4 or 7 intermediate objects per segment/triangle.
- **`scenePBRUploadLights` dirty tracking**: a content hash stamped on each uniforms struct skips the ~30 `gl.uniform*` calls per program per frame when lights + environment haven't changed. Three call sites (main + skinned + instanced programs) share a once-per-frame hoisted hash so the cost is paid once instead of three times.
- **Per-light / per-environment cached sub-hashes**: `normalizeSceneLight` and `normalizeSceneEnvironment` stamp `_lightHash` / `_envHash` at mutation time. `scenePBRLightsHash` combines those cached values instead of re-walking every field on every frame. `sceneApplyTransitionPatch` re-stamps duck-typed so transitions that mutate lights keep their hashes in sync. **Measured speedup: 27× on the warm path** (13µs → 479ns on a 3-light fixture).
- **`scenePBRUploadExposure` dirty tracking**: the same pattern with direct field caching instead of hashing — only 2 uniforms, so strict-equal comparison on cached primitives is simpler and collision-free.
- **Dead code removal**: `projectSceneObject`, `sceneWorldObjectSegments`, and `sceneMotionOffset` are dropped entirely — they had zero callers in the concatenated bundle.

### Runtime Asset Serving

- **Dev-mode manifest root fix**: `App.SetRuntimeRoot` now propagates into `island.SetManifestRoot`, so the HTML renderer's manifest lookup stays aligned with the file-serving root. Dev-mode setups where `runtimeRoot` points at the gosx source tree no longer produce silent 404s on hashed asset URLs.

### Browser Frame-Time Bench (`/demos/scene3d-bench`)

A new gosx-docs page that drives the Scene3D render pipeline under real WebGL and displays a live overlay with min/p50/p95/max/mean per-frame duration. Measured via `performance.mark("scene3d-render-start" / "scene3d-render-end")` gated behind `window.__gosx_scene3d_perf === true` — single truthy check when disabled, zero cost on production pages.

Five workloads selectable via `?workload=...`:
- **`static`** — 5 PBR meshes, no postfx, no animation. Baseline for the dirty-tracked fast path.
- **`pbr-heavy`** — 30 shiny spheres in a ring with shadows + full postfx chain.
- **`thick-lines`** — 12 thick bolts split across opaque / alpha / additive blend passes.
- **`particles`** — 2000-particle compute cloud with drift motion. Dynamic scene baseline.
- **`mixed`** — default. 15 PBR meshes + 6 additive lightning bolts + postfx + shadows.

### Scene3D Microbenchmark Harness

`client/js/runtime.bench.js` is a standalone Node harness that loads the bootstrap bundle in a VM context with `window.__gosx_bench_exports = true` and runs per-function microbenchmarks on the Scene3D hot path. No external deps, reports min/p50/p95/max/mean/std plus total iterations.

```bash
node client/js/runtime.bench.js                    # default 50k iterations
node client/js/runtime.bench.js -n 100000 -w 2000  # custom sample count
node client/js/runtime.bench.js --only Lights,Hash # substring filter
node client/js/runtime.bench.js --json             # machine-readable output
```

Composite "simulated frame" benchmark chains the hot-path calls a real render() makes on a steady-state static scene (hash + exposure × 3 + lights × 3 + thick-line expansion) and reports **2.29µs per frame** — 0.014% of a 60fps budget after the sweep.

### gts-suite `--exclude` (companion release)

The `gts` code-analysis CLI (separate repo, [github.com/odvcencio/gts-suite](https://github.com/odvcencio/gts-suite)) gained a `-X / --exclude` persistent flag so `gts analyze hotspot` can filter concatenated generated bundles like `client/js/bootstrap.js` without editing workspace `.gtsignore` files. This unblocked the gosx perf sweep by surfacing real source hotspots instead of build-output noise.

## v0.15.0

### Breaking Changes

**Default PostFX resolution cap**: `scene.PostFX` now enforces a default framebuffer resolution cap of 1080p (2,073,600 pixels) for the postfx offscreen pipeline. On displays exceeding this resolution, the postfx chain is downscaled uniformly and the result is linearly upsampled to the canvas. This protects against multi-hundred-megabyte framebuffer allocations on high-DPR displays. To restore v0.14.0 behavior (full-resolution postfx), set `MaxPixels: scene.PostFXMaxPixelsUnbounded` explicitly.

**Default shadow pixel cap**: `scene.Shadows` is a new top-level Props field that enforces a default per-shadow-map cap of 1024² (1,048,576 pixels). Directional and spot lights with `ShadowSize: 2048` or `4096` are silently scaled down to fit the cap on both WebGL and WebGPU backends. To restore v0.14.0 behavior (honor each light's full `ShadowSize` without a global cap), set `Shadows: scene.Shadows{MaxPixels: scene.ShadowMaxPixelsUnbounded}` explicitly.

### PostFX Resolution Cap

**`scene.PostFX.MaxPixels int`**: Caps postfx offscreen framebuffers at a pixel count, uniformly scaling the pipeline when the canvas exceeds the cap. The zero value applies the safe 1080p default. Set to `scene.PostFXMaxPixelsUnbounded` to opt out of capping entirely.

**`scene.Bloom.Scale float32`**: Optional bloom-internal downscale factor applied on top of the main cap. The zero value preserves v0.14.0 behavior (0.5 half-res ping-pong buffers). Values outside (0, 1] are silently clamped to the default.

**Preset constants**: `scene.PostFXMaxPixels540p`, `PostFXMaxPixels720p`, `PostFXMaxPixels1080p`, `PostFXMaxPixels1440p`, and `PostFXMaxPixels4K` for common cap sizes. `PostFXMaxPixelsUnbounded` opts out entirely.

**WebGPU parity**: The WebGPU runtime (`16a-scene-webgpu.js`) honors `MaxPixels` at full parity with the WebGL runtime — the memory guarantee holds on both backends.

### Shadow Map Pixel Cap

**`scene.Shadows.MaxPixels int`**: Caps individual shadow maps at this many pixels. When a light's `ShadowSize` would exceed the cap, the pipeline scales it down uniformly (e.g., a light requesting `ShadowSize: 4096` with `MaxPixels: 1048576` gets a 1024 shadow map — memory drops from ~64 MB to ~4 MB per light).

**Preset constants**: `scene.ShadowMaxPixels512`, `ShadowMaxPixels1024`, `ShadowMaxPixels2048`, and `ShadowMaxPixels4096`. `ShadowMaxPixelsUnbounded` opts out entirely.

**WebGPU parity**: Both WebGL and WebGPU shadow pipelines honor the cap through a shared `resolveShadowSize` helper.

### Runtime Asset Serving

**Dev-mode runtime root fix**: `App.SetRuntimeRoot` now propagates the chosen root into `island.SetManifestRoot`, so the HTML renderer's manifest lookup stays aligned with the file-serving root. Previously, dev-mode setups where `runtimeRoot` pointed at the gosx source tree caused silent 404s on hashed asset URLs because the renderer read the manifest from the app CWD while the file server looked under the runtime root. The new `island.SetManifestRoot` / `ResetManifestRoot` pair is also available for tests that need fine-grained manifest-root control.

### Internal Refactors

**Shared post-processing helpers**: `resolvePostFXFactor` and the new `resolveShadowSize` are extracted to a shared `client/js/bootstrap-src/15a-scene-postfx-shared.js` module, replacing per-renderer duplication between the WebGL and WebGPU paths.

### Bug Fixes

**Point sprite sizing**: `gl_PointSize` now scales against the render target rather than the canvas, fixing a latent bug where high-DPR displays produced oversized stars when post-processing was active.

## v0.14.0

### `gosx/field` Module

New `field` package providing a 3D vector field type with trilinear sampling, standard operators (Advect, Curl, Divergence, Gradient, Blur, Resample), per-component scalar quantization at 4–8 bits with optional delta encoding, and `gosx/hub` integration for live field broadcast across WebSocket connections. Designed as the foundation for volumetric rendering, particle advection, fluid simulation, and any consumer that needs structured 3D data — independent of any renderer.

A 64³ scalar field at 6 bits packs to ~200 KB on the wire. A 64³ vec3 field packs to ~600 KB. Delta encoding shrinks subsequent updates further when the field is temporally coherent. The codec reuses the same per-component min/max scalar quantization pattern proven in `scene/compress.go`.

Hub streaming maintains a per-(hub, topic) subscriber registry inside the field package itself. `PublishField` does dual dispatch: the decoded `*Field` flows to local in-process subscribers via Go channels, while the JSON-encoded `Quantized` payload goes to connected WebSocket clients via `hub.Broadcast`. Successive publishes automatically delta-encode against the previous field for that topic.

### Scene3D PostFX Go API

`scene.PostFX` adds a Go-side post-processing effect chain on top of the existing JS-side post-processor. The previously-dormant FBO + ping-pong + ACES tone mapping + bloom infrastructure in the WebGL2 and WebGPU renderers is now driven by typed Go effects: `Tonemap`, `Bloom`, `Vignette`, `ColorGrade`. A typical chain looks like:

```go
scene.PostFX{Effects: []scene.PostEffect{
    scene.Bloom{Threshold: 0.65, Strength: 0.6, Radius: 8},
    scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1.0},
}}
```

The new `PostEffect` interface is sealed via an unexported method so external packages cannot define their own effects without coordination with the renderer. Effect chains run in declaration order, ping-ponging through HDR offscreen targets before compositing to the canvas.

### `Environment.ToneMapping` Backwards-Compat Migration

Existing scenes that used `Environment.ToneMapping = "aces"` (and `Environment.Exposure`) keep working unchanged. The compile path now synthesizes a `Tonemap` PostEffect from those fields when `PostFX.Effects` does not already include one — the explicit Go API takes precedence when present, and the legacy fields keep working when it's absent. The synthesized effect routes through the new PostFX pipeline so the inline tonemap branches in the PBR fragment shader stay disabled.

## v0.13.0

### Authoritative Simulation Module

New `sim` package providing server-authoritative game simulation over gosx hubs. Games implement a four-method `Simulation` interface (Tick, Snapshot, Restore, State) and the `sim.Runner` handles everything else: fixed-rate tick loop, input collection from hub clients, state broadcast, 128-frame snapshot ring buffer for rollback, replay recording with full input logs, and spectator sync on join. One line to get tournament-grade netcode: `sim.New(hub, game, sim.Options{TickRate: 60})`.

### Server Gzip Middleware

`server.EnableGzip()` adds response compression with proper Hijacker/Flusher support so WebSocket upgrades and streaming still work. Pooled gzip writers, skips pre-compressed responses and WebSocket upgrades automatically.

### WASM Debug Stripping

Production builds now strip DWARF debug sections from WASM binaries via `wasm-opt --strip-debug --strip-producers`. Debug symbols were 45% of the binary (1.3 MB) and served no purpose in the browser. Result: 1032 KB → 526 KB gzipped, a 49% reduction. Dev builds retain debug symbols.

### WASM Data Section Externalization (experimental) — withdrawn

**Withdrawn on 2026-07-27. This entry described a feature that never shipped. Read the correction below, not the paragraph it corrects.**

The original entry said: "`wasmExternalizeData` post-processor splits the WASM data section (strings, type tables, reflection metadata) into a separate file for parallel loading. The browser can start compiling WASM code while the data section downloads independently."

Only the writer half existed. `wasmExternalizeData` sat in `cmd/gosx/wasmstrip.go` with no caller in the build, no test, and no loader in the browser bootstrap. No build ever produced a `.data` sidecar and no page ever fetched one, so no user saw the parallel load this entry promised. The code was removed in the Unreleased section above.

## v0.12.0

### Scene3D Per-Component Compression

Position arrays are now deinterleaved before quantization so each axis gets its own min/max codebook. Previously, interleaved XYZ data shared one range, destroying precision on axes with smaller extents (e.g., a flat galaxy's Y axis spanning 10 units quantized against X/Z spanning 400 units). The client-side decompressor reinterleaves after dequantization. Controlled by the existing `Compression.BitWidth` setting — no API changes needed. The `positionStride` field is plumbed through the IR and legacy serialization path automatically.

### Particle Emitter Rotation

`ParticleEmitter` now accepts a `Rotation Euler` field. The spiral, disc, and sphere emitters apply the rotation to emitted particle positions so compute particle systems can match a tilted parent geometry. Both the WebGPU (WGSL) and CPU fallback paths apply the ZYX Euler rotation matrix. This fixes the horizontal-band artifact when a spiral emitter is used with a tilted galaxy scene.

### Editor Module

New `editor` package providing a rich text editing foundation: toolbar component with default markdown actions, undo/redo history with coalescing, `LocalDocument` text model, tree-sitter based syntax highlighting for markdown, input system with IME support, and signal-driven reactivity. Build-time factory registry for engine lockdown after init.

### Scene3D Improvements

Lighting, input, mount, glTF, and WebGPU rendering improvements across the Scene3D pipeline. Transition system additions for smooth state morphing.

## v0.11.0

### Selective Runtime Bootstrap

GoSX now ships a real selective bootstrap path for non-scene runtime pages instead of the previous full-vs-lite split.

**Selective runtime bundle**: Added `bootstrap-runtime.js` plus feature chunks for islands, engines, and hubs. Pages now load only the runtime features they declare:
- **Lite pages** keep `bootstrap-lite.js`
- **Islands / hubs / non-Scene3D engines** use `bootstrap-runtime.js` plus the matching feature chunk(s)
- **Scene3D pages** keep the full `bootstrap.js`

**Shared wasm runtime gating**: The page runtime now emits `runtime.wasm` and `wasm_exec.js` only when they are actually needed. Hub-only pages, managed video pages, and native JS engine pages no longer pay for the shared Go wasm bridge.

**Runtime asset pipeline**: Build manifests, compat asset serving, static export, and `gosx build` / `gosx export` / `gosx dev` now understand `bootstrap-runtime.js` and the `bootstrap-feature-*` assets, so selective bootstrap works in source builds, hashed build manifests, and static-export compatibility copies.

**Document/runtime contract cleanup**: Default `server.App` rendering now injects managed runtime head assets correctly before the document is finalized, and the document contract now distinguishes bootstrap from shared-runtime usage instead of treating every `full` bootstrap page as a shared wasm page.

### Dependency Wiring

**Published TurboQuant dependency**: Replaced the local `replace github.com/odvcencio/turboquant => ../turboquant` workflow with the published `github.com/odvcencio/turboquant v0.1.0`, so `cmd/gosx` build/export integration tests can resolve wasm runtime dependencies from clean starter apps.

## v0.10.0

### TurboQuant Vector Intelligence

**`quant` package**: Pure-Go implementation of the TurboQuant algorithm (arXiv:2504.19874). Compresses high-dimensional vectors to 1-8 bits per coordinate, within ~2.7x of information-theoretic optimum. MSE-optimal quantizer via random rotation + Lloyd-Max codebook. Inner-product-optimal quantizer via MSE + 1-bit QJL residual with unbiased estimation. Deterministic via `NewWithSeed`. Zero-alloc inner product in rotated domain. `PrepareQuery` amortizes O(d²) projection for search workloads. 53μs quantize, 52μs inner product at dim=384.

**`vecdb` package**: In-memory quantized vector search index. Zero indexing time (data-oblivious quantization). Add/Remove/Search with `PrepareQuery` + `InnerProductPrepared` scan and min-heap top-k selection. Thread-safe via `sync.RWMutex`. O(1) swap-and-pop removal. 45ms search over 1K vectors at dim=64.

**`embed` package**: Provider interface for external embedding APIs (OpenAI, Cohere, etc.) plus BPE tokenizer with vocabulary/merge loading, special token support, and auto-detection of Ġ space-prefix convention.

**`semantic` package**: Three AI-native primitives:
- **SemanticCache** — cache responses by vector similarity instead of exact URL. Similar queries share cached responses above a configurable threshold.
- **SemanticRouter** — match requests to handlers by embedding similarity. Route by meaning, not URL pattern. Primary consumer: AI agents calling APIs without needing schemas.
- **ContentIndex** — index page content for related-page discovery and semantic search.

### CRDT Vector Compression

**`VectorValue` type**: Store high-dimensional vectors in CRDT documents using TurboQuant compression. All replicas use a deterministic seed for byte-identical output, preventing spurious merge conflicts. 16x bandwidth reduction at 2-bit (96 bytes for 384-dim vs 1,536 raw). Participates in existing LWW merge semantics.

### Scene3D Compression Pipeline

**Scalar quantization for vertex transport**: Per-chunk min/max quantization compresses positions, sizes, transforms, and animation keyframes. Metadata is 8 bytes per chunk (min + max) instead of a rotation matrix.

**Client-side JS dequantizer**: Complete end-to-end pipeline — Go quantizes during IR lowering, JS dequantizes at scene init before the render loop. Base64 decode → unpack b-bit indices (1/2/4/8-bit fast paths) → scalar dequantize → vertex buffers.

**Progressive mesh loading**: `Compression{BitWidth: 4, Progressive: true}` ships 2-bit preview alongside 4-bit full resolution. Client renders preview immediately, upgrades to full after first paint via `requestIdleCallback`. No loading spinner.

**Quantization-based LOD**: `Compression{LOD: true}` stores both preview and full resolution. Per-frame, each object's camera distance determines which resolution renders. Objects beyond `LODThreshold` (default 20 units) use the preview. Crossing the threshold triggers buffer rebuild.

**Animation keyframe compression**: `AnimationClip` and `AnimationChannel` scene graph nodes with compressed `Times` and `Values` arrays. 32-joint skeleton at 60 keyframes, 4-bit: 92% compression (15KB vs 182KB). Progressive preview keyframes for instant playback.

## v0.9.0

### Bug Fixes

**Route handler error propagation**: Route handlers that encounter render errors no longer panic. Added `ctx.SetHandlerError(err)` to `RouteContext` and a check in `buildHandler` that dispatches through the error handler chain. The `defer recover()` safety net remains for unexpected panics, but normal render errors now flow through the error page system without crashing the process.

**CRDT API safety**: `Doc.Save()`, `Doc.Fork()`, and `Doc.Commit()` now return errors instead of panicking on encode failures. `Save()` returns `([]byte, error)`, `Fork()` returns `(*Doc, error)`, `Commit()` returns `(ChangeHash, error)`. Internal `commitPending` and `flushPendingForSnapshot` propagate errors. All callers in `crdt/`, `hub/`, and `client/bridge/` updated.

### Documentation Site Redesign

Complete ground-up rebuild of the gosx-docs example app. The old Paper & Ink site is gone. The new site is a maximalist, dual-mode experience that proves GoSX by being built with GoSX at full power.

**Design system**: Dual-mode token architecture (dark immersive + light editorial) built on the m31labs.dev visual language. Space Grotesk + Inter + JetBrains Mono font stack. Fluid clamp() typography and spacing. Glass morphism, chrome text gradient, gold accent family. WCAG 2.2 AA minimum with verified contrast ratios. Forced-colors override for Windows High Contrast Mode.

**Showroom homepage**: Full-viewport 3D hero scene (PBR meshes, 2000 GPU compute particles, orbit controls, ACES tone mapping). Three-statement pitch section. Eight capability showcase sections alternating dark/light. Proof point stat cards with TextBlock server-measured values. Scroll reveal with IntersectionObserver stagger.

**17 reference pages** where the docs ARE live demos:
- Light mode (11): Getting Started, Routing, Forms, Auth, Runtime, Images, Text Layout, Motion, Streaming, Compiler, Deployment
- Dark mode (5): Islands, Signals, Engines, 3D Engine (with inline PBR scene), Hubs & CRDT

**3 standalone demos**: Galaxy (2800 GPU compute particles), Geometry Zoo (PBR primitives with orbit controls), CMS Editor (block editor with publish action).

**Navigation**: Floating pill nav (translucent over dark, solid over light). Page-scoped TOC rail on reference pages. Full-screen overlay with focus trap on mobile.

**Accessibility**: Skip links (content + navigation + TOC). `prefers-reduced-motion` global kill switch with static 3D fallbacks. Focus-visible gold rings on all interactive elements. ARIA landmarks, live regions, descriptive labels. 44px minimum touch targets. 400% zoom reflow.

**Micro-interactions**: Link underline draw (left-to-right, gold). Card hover lift with chrome gradient border. Button press scale. Code block hover highlight. Page transitions (fade out 150ms, fade in 300ms). Glass panel tooltips with spring easing.

## v0.8.0

### Tier 2: Visual Quality

**HDR exposure control**: `Environment.Exposure` scales scene brightness before tone mapping. `Environment.ToneMapping` selects ACES filmic (default), Reinhard, or linear output. Postprocessing automatically disables built-in tone mapping.

**Spot lights**: `SpotLight` with cone angle, penumbra (soft edge), distance attenuation, and shadow casting. PBR shader computes inner/outer cone cutoff with smooth falloff.

**Hemisphere lights**: `HemisphereLight` with sky/ground color blend based on surface normal direction. Provides ambient lighting that varies with orientation.

**MSAA**: Canvas-level multisampling verified working for non-postprocessing scenes via the existing `antialias: true` context flag.

**5 light types** in the PBR shader: ambient, directional, point, spot, hemisphere.

## v0.7.0

### Tier 1: WebGPU, Instancing, GPU Compute Particles

**WebGPU backend** (2,447 lines): Full PBR renderer ported to WGSL — Cook-Torrance BRDF, shadow maps with comparison sampling, postprocessing chain, exponential fog. Points rendered as instanced billboard quads (WebGPU has no gl_PointSize). Async device initialization, pipeline caching by material+geometry signature, storage buffer light arrays, bind group architecture (per-frame / per-material / per-object).

**Instanced rendering**: `InstancedMesh` node draws N copies of one geometry in a single draw call. WebGL2 via `drawArraysInstanced` + `vertexAttribDivisor`, WebGPU via native instancing. Per-instance mat4 transforms from Go-declared positions/rotations/scales. Geometry generation for box, plane, sphere with normals/UVs/tangents. Geometry cache by kind+dimensions. Performance target: 10K instances at 60fps.

**GPU compute particles** (664 lines): `ComputeParticles` node declares a particle system that simulates entirely on GPU. WGSL compute shader with 4 emitter types (point, sphere, disc, spiral), 5 force types (gravity, wind, turbulence, orbit, drag), deterministic hash RNG, lifetime/respawn, color/size/opacity interpolation over lifetime. CPU fallback for WebGL2 (capped at 10K particles). Go API: one struct configures 100K particles at zero CPU cost.

**Auto backend selection**: WebGPU → WebGL2 PBR → WebGL2 legacy → Canvas 2D. Transparent to scene authors.

**Go API**: `InstancedMesh`, `ComputeParticles`, `ParticleEmitter`, `ParticleForce`, `ParticleMaterial` types with full IR lowering and render bundle transport.

## v0.6.0

### 3D Engine Phase 2-3

Production-grade 3D rendering platform built into GoSX's native Scene3D.

**Renderer**: PBR WebGL2 backend with Cook-Torrance BRDF, per-pixel lighting (8 lights), shadow maps (PCF), postprocessing (bloom, tone mapping, vignette, color grading), exponential fog. Draw-plan abstraction for future WebGPU backend. Split 5K LOC monolith into 10 focused modules.

**Points primitive**: GL_POINTS particle system with per-vertex size/color, size attenuation, additive blending, depth write control, pinwheel spin animation, scroll-driven camera.

**Asset pipeline**: Built-in glTF/GLB loader (meshes, PBR materials, textures, animations, skins). Animation mixer with keyframe interpolation, quaternion slerp, crossfading. Skeletal animation with vertex skinning (64 joints).

**Interaction**: Raycast scene picking (Moller-Trumbore ray-triangle with AABB broad phase) replacing bounds-based detection.

**Go API**: `StandardMaterial`, `CylinderGeometry`, `TorusGeometry`, `Points`, shadow fields, animation fields, `ScrollCameraStart`/`ScrollCameraEnd`, fog, `EffectComposer`.

**Performance**: Zero per-frame allocations in animation hot path, cached vertex data, pre-allocated scratch buffers, binary keyframe search, persistent GPU buffers.

**Galaxy demo**: 2,800-particle galaxy with spiral arms, scroll camera, fog — replaces three.js on m31labs.dev with 62% less JS over the wire (80KB gzipped savings).

## v0.3.2

- **fix(isr):** stale ISR pages now snapshot the existing artifact before background regeneration starts, so the first stale response cannot race ahead and serve the freshly regenerated HTML.
- **fix(test):** hardened hub websocket bootstrap tests to wait for the `__welcome` event without assuming it always arrives before every join broadcast once multiple clients connect.

## v0.3.1

- **fix(eval):** `nil == ""` now returns `true` in template expressions, so unbound variables like `flash.contact` compare equal to empty string instead of rendering conditional branches incorrectly.
- **release:** rolls the `v0.2.4` template-eval fix forward onto the `v0.3.x` line without backing out the native text layout, managed video, or managed motion work shipped in `v0.3.0`.

## v0.3.0

- **feat(text-layout):** `TextBlock` now supports explicit native server-measured layout with `mode="native"` / `TextBlockModeNative`, keeping pages off the bootstrap layer when final wrapped HTML should come from the server.
- **feat(video):** `server.Video`, `ctx.Video`, and `<Video />` now emit a real server `<video>` baseline with authored `<source>` and `<track>` children, and the managed runtime upgrades that baseline in place for HLS, sync, and shared media signals.
- **feat(motion):** added `server.Motion`, `ctx.Motion`, and the `.gsx` `<Motion />` builtin for bootstrap-managed DOM motion presets with `load`/`view` triggers, timing controls, and reduced-motion awareness.
- **docs:** refreshed the README and gosx-docs coverage for engines, video, motion, and native-vs-bootstrap text layout.
- **fix(ci):** restored `make fmt-check` on `main` by formatting `server/runtime_assets.go`.

## v0.2.4

- **fix(eval):** `nil == ""` now returns `true` in template expressions — unbound variables like `flash.contact` compare equal to empty string instead of being a distinct nil that renders `<If>` bodies incorrectly

## v0.2.3

- **fix(css):** Global selectors (`body`, `html`, `:root`, `*`, `*::before`, `*::after`, `::selection`, `::placeholder`) in sidecar CSS are no longer scoped — they pass through to the document directly
- **fix(server):** `/gosx/bootstrap.js` serves a minimal stub script when `gosx build` has not been run, instead of returning 404. The stub initializes the gosx runtime namespace and auto-mounts registered engines from the page manifest.

## v0.2.2

- **feat(route):** Added underscore param convention as Go-compatible alternative to bracket syntax
  - `_slug` directory → `{slug}` route parameter (single underscore = dynamic param)
  - `__path` directory → `{path...}` route parameter (double underscore = catch-all)
  - Valid Go package names, works with `go mod tidy`, `go build ./...`, and module imports
  - Legacy `[slug]` bracket syntax still supported for backward compatibility

## v0.2.1

- **fix(ir):** HTML entities (`&rarr;`, `&mdash;`, etc.) in `.gsx` text are now decoded to UTF-8 characters instead of being double-escaped
- **fix(ir):** `<script>` and `<style>` element content is now treated as raw text, preventing HTML escaping of `&&`, `<`, etc. inside inline scripts
- **fix(build):** `gosx build` no longer generates invalid Go import paths for `[slug]` dynamic route directories
- **fix(route):** Pattern conflicts between `__actions` and wildcard siblings now produce a clear diagnostic error instead of a raw panic

## v0.2.0

### Authentication

- added session-backed auth manager with `auth.New()`, `Require` middleware, and `Current()` user context
- added GitHub OAuth provider (`auth.GitHubProvider`) with automatic email fetching
- added Google OAuth provider (`auth.GoogleProvider`)
- added custom OAuth providers with `OAuthUserResolverFunc`
- added magic link passwordless auth with configurable resolver
- added WebAuthn/passkey auth with register and login flows
- added role-based access control via `RequireRole` middleware

### Engine System

- added Surface engine primitive for dedicated canvas/WebGL/WebGPU workloads
- added Scene3D engine with server-side render bundle generation
- added pixel-surface engine runtime with managed GPU framebuffers
- added 3D perspective rendering with world-space coordinates, frustum culling, and depth sorting
- added material system with presets (flat, glow, ghost, glass, matte) and blend modes
- added fluent `Builder` API for program construction
- added box, sphere, pyramid, and plane 3D primitives
- added scene label support with collision avoidance, occlusion, and priority layout
- added shared engine runtime with program-driven scenes
- added input providers with batched signal delivery (pointer, keyboard)

### Islands and Reactivity

- added shared signals across islands (prefixed with `$`)
- added `Each`/`For` rendering with resolved tree reconciliation
- added keyed reconciliation with auto-key stabilization
- added event field access in island handlers
- added string concatenation in VM expressions
- added raw props object access in island expressions

### File-Based Routing

- added directory-scoped modules (`DirModule`) with inherited middleware
- added file-route metadata sidecars (`page.server.go`)
- added sidecar CSS ownership and layer tracking
- added `route.config.json` for directory-scoped cache and header config
- added spread attribute support in file renderer
- added auto-resolved Go components from `Funcs`, `Values`, and dotted paths
- added not-found error handling for data loaders

### Server and Runtime

- added client-side page navigation with head/body swaps and scroll restoration
- added managed form submission via fetch with navigation runtime
- added ISR serving for prerendered bundles
- added static export (`gosx export`) with prerender pipeline
- added production build pipeline with hashed runtime assets and edge bundle artifacts
- added CSS layer architecture with ownership metadata and global styles
- added JSON request observer for structured logging
- added path traversal protection and runtime manifest caching
- added CSRF token injection in form fetch requests

### Text Layout

- added browser-backed text measurement and layout engine
- added grapheme-aware text layout with word segmentation
- added `TextBlock` primitive for framework-level text layout
- added server-side sizing hints, tab stops, soft hyphens, and CJK punctuation
- added `maxLines` and overflow support for text truncation
- added i18n and vertical writing mode support
- added text layout caching with font loading invalidation

### CRDT

- added document core, sync messages, and hub transport for real-time collaboration

### CLI

- added `gosx fmt` with `--check` mode
- added `gosx check` integration test for `.gsx` files
- added `gosx lsp` language server
- added `gosx init --template docs` scaffold

### Docs and Examples

- added gosx-docs reference app with CMS demo, Scene3D demo, auth flows, streaming, and ISR
- rewrote README with clearer structure and user focus
- renamed JSX terminology to native GSX throughout

### Internal

- modularized `bootstrap.js` with split source files and build step
- extracted helper functions across client, route, and VM packages for readability
- optimized WebGL state with cached blend/depth and static geometry buffers
- added capability-aware rendering and resilient WebGL fallback
- added `prefers-reduced-motion` and scroll handling
- added environment, document, and presentation observation APIs

## v0.1.0

- formalized the initial GoSX release line with a repo-level `gosx.Version`
- completed the zero-manual-wiring island path for compiled `.gsx` islands
- added build-manifest loading for hashed runtime and island assets
- hardened actions, hubs, server timeouts, HTML escaping, and build failure handling
- added repeatable repo tooling with `make test`, `make test-race`, `make test-wasm`, `make build-runtime`, and `make ci`
- added CI coverage for format checks, race tests, js/wasm runtime tests, CLI build, and WASM runtime build
- added js/wasm runtime tests that compile `.gsx` islands, hydrate them through `__gosx_hydrate`, dispatch via `__gosx_action`, and assert the client patch stream
