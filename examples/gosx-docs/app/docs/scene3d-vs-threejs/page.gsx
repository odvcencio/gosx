package docs

import ui "../../ui"

func Page() Node {
	return <div>
		<section id="summary">
			<h2>Summary</h2>
			<p>
				three.js is an imperative JavaScript rendering library. Scene3D is the 3D layer of a Go web framework where scenes, materials, shaders and physics are declared in Go and drawn by WebGPU, WebGL2, Canvas2D or a headless Go preview renderer depending on the scene and device.
			</p>
			<p>
				Pick by the work around the canvas rather than by a feature count. Reach for three.js when a standalone JavaScript scene is the whole job. Reach for Scene3D when the scene belongs inside a Go application with server rendering, typed signals and shared physics or animation. The <a href="/docs/scene3d" data-gosx-link="true">Scene3D guide</a> and <a href="/demos/beacon" data-gosx-link="true">Blackglass Coast demo</a> show what the GoSX side feels like in practice.
			</p>
			<div class="vs-stat-row">
				<ui.StatCard Value="Typed Go" Label="scene authoring and lowering" />
				<ui.StatCard Value="WebGPU + WebGL2" Label="parity renderers + headless Go" />
				<ui.StatCard Value="RenderGraph DAG" Label="aliased targets and froxel fog" />
				<ui.StatCard Value="Per route" Label="capability-selected chunks" />
			</div>
		</section>
		<section id="overlap">
			<h2>Two different starting points</h2>
			<p>
				Both draw PBR meshes, skeletal characters, instancing, shadows and post-processing. The practical difference is where the surrounding machinery lives. One library keeps a scene in JavaScript and leaves the rest of the application to you. The other keeps the scene in Go beside routing, server rendering and state. Read the coverage table for honest limits on each side rather than a ranking.
			</p>
			<ul>
				<li>
					<strong>Integrated in GoSX</strong>
					server-authored SSR and WASM state, deterministic Go physics and animation graphs, a declarative WebGPU <span class="inline-code">RenderGraph</span> with transient memory aliasing, GPU-driven Hi-Z culling, <span class="inline-code">ComputeGraph</span> (Elio) and <span class="inline-code">Surface v2</span> (Selena) shader pipelines, server-computed capability verdicts, and browser-free golden-hash verification.
				</li>
				<li>
					<strong>What three.js offers by breadth</strong>
					many file-format loaders, mature WebXR, <span class="inline-code">TSL</span> node-graph shaders, <span class="inline-code">three-gpu-pathtracer</span>, <span class="inline-code">three-mesh-bvh</span>, React wrappers (<span class="inline-code">react-three-fiber</span> / <span class="inline-code">drei</span>), and a script-tag quickstart with no Go toolchain required.
				</li>
			</ul>
		</section>
		<section id="coverage-table">
			<h2>Coverage by Area</h2>
			<p>
				How GoSX Scene3D compares against three.js across core 3D subsystems. Capabilities differ by backend, so check the <a href="/docs/scene3d" data-gosx-link="true">Scene3D guide</a> before relying on a row.
			</p>
			<div class="vs-table-wrap">
				<table class="vs-matrix">
					<caption>
						Feature and architecture comparison between GoSX Scene3D and three.js.
					</caption>
					<thead>
						<tr>
							<th scope="col">Area</th>
							<th scope="col">GoSX today</th>
							<th scope="col">Tradeoffs and Remaining Gaps</th>
						</tr>
					</thead>
					<tbody>
						<tr>
							<th scope="row">Render pipeline &amp; volumetrics</th>
							<td>Declarative WebGPU <span class="inline-code">RenderGraph</span> DAG + resource aliasing, 3D froxel volumetrics</td>
							<td>
								GoSX compiles pass lifetimes and aliases transient GPU allocations automatically; three.js relies on <span class="inline-code">WebGPURenderer</span> / custom render-pass wiring.
							</td>
						</tr>
						<tr>
							<th scope="row">Lights &amp; shadows</th>
							<td>7 light types, <span class="inline-code">FeatureManyLights</span> clustered lighting, <span class="inline-code">ShadowAtlasAllocator</span></td>
							<td>
								<span class="inline-code">RectAreaLight</span> specular uses fitted LTC tables on WebGPU and WebGL2 (anisotropic highlights use a representative point); <span class="inline-code">LightProbe</span> shades up to nine spherical harmonic coefficients.
							</td>
						</tr>
						<tr>
							<th scope="row">Materials &amp; shaders</th>
							<td>Extended PBR (dispersion, anisotropy, iridescence, clearcoat, sheen, transmission) + Selena Surface v2 &amp; <span class="inline-code">selenaDisplace</span></td>
							<td>
								One <span class="inline-code">.sel</span> source compiles to WGSL and GLSL at build time; Studio has a small material node graph for previews, but Scene3D has no node material system comparable to three.js TSL.
							</td>
						</tr>
						<tr>
							<th scope="row">Post-processing &amp; OIT</th>
							<td>19 <span class="inline-code">PostEffect</span> types: GTAO, SSR, RCAS (<span class="inline-code">Sharpen</span>), WBOIT, <span class="inline-code">TAA</span> upscaling (<span class="inline-code">FeatureTemporalUpscale</span>), SMAA, FXAA, bloom (color/specular/mip), AgX/GT</td>
							<td>
								Built-in WebGPU and WebGL2 parity passes for GTAO, SSR, Shadow Atlas, RCAS, and WBOIT; three.js still has broader community-contributed passes (glitch, pixel, halftone).
							</td>
						</tr>
						<tr>
							<th scope="row">Compute &amp; simulation</th>
							<td>Elio <span class="inline-code">ComputeGraph</span> + <span class="inline-code">gosx:elio:</span> resource bus, <span class="inline-code">ComputeParticles</span>, 5-kernel <span class="inline-code">WaterSystem</span></td>
							<td>
								Generic compute graphs run ahead of rendering on WebGPU (and gather on WebGL2) with live texture/buffer binding; three.js exposes lower-level <span class="inline-code">compute()</span> nodes.
							</td>
						</tr>
						<tr>
							<th scope="row">Instancing &amp; culling</th>
							<td><span class="inline-code">Props.GPUDriven</span> indirect draw + two-phase Hi-Z occlusion, <span class="inline-code">EXT_mesh_gpu_instancing</span>, <span class="inline-code">LODGroup</span>, GPU crowds</td>
							<td>
								First-class GPU culling in core with separate pre-frame command buffers; three.js requires custom compute shaders or <span class="inline-code">BatchedMesh</span> addons.
							</td>
						</tr>
						<tr>
							<th scope="row">WebGL2 &amp; transport</th>
							<td>WebGL2 VAO/UBO turbo (<span class="inline-code">std140</span> + <span class="inline-code">WEBGL_multi_draw</span>) + zero-copy <span class="inline-code">CommandRing</span> &amp; worker offload</td>
							<td>
								Shared-memory 80-byte binary ring records drive transforms, visibility, and scalars from workers; three.js runs imperative JS object mutations on the main thread unless user-offloaded.
							</td>
						</tr>
						<tr>
							<th scope="row">Loaders &amp; streaming</th>
							<td>glTF 2.0 / GLB (indexed geometry, <span class="inline-code">EXT_meshopt_compression</span>, worker decode, Wave B <span class="inline-code">KHR_materials_*</span>) + <span class="inline-code">GoSXMipChain</span> BC7 mip streaming</td>
							<td>
								glTF is the only mesh format (no FBX, OBJ or USDZ loader; PLY is read for Gaussian splats). <span class="inline-code">KHR_draco_mesh_compression</span> and <span class="inline-code">KHR_texture_basisu</span> work when the page supplies decoder files through <span class="inline-code">__gosx_scene3d_gltf_codecs</span>.
							</td>
						</tr>
						<tr>
							<th scope="row">Animation &amp; physics</th>
							<td>Keyframes, compute/vertex skinning, <span class="inline-code">motion/animgraph</span>, <span class="inline-code">Model.MorphWeights</span>, <span class="inline-code">JointScales</span>, <span class="inline-code">Attachments</span>, deterministic Go physics</td>
							<td>
								Authoritative server/WASM physics (DBVH, CCD, capsules, joints, terrain) + Go animation evaluation; three.js delegates physics and state machines to external packages (Rapier, Ammo).
							</td>
						</tr>
						<tr>
							<th scope="row">Geometry &amp; raycasting</th>
							<td>15 primitives/builders (<span class="inline-code">Capsule</span>, <span class="inline-code">Lathe</span>, <span class="inline-code">Tube</span>, <span class="inline-code">Parametric</span>, earcut <span class="inline-code">Polygon</span>) + Go BVH raycaster + <span class="inline-code">r32uint</span> GPU pick</td>
							<td>
								Go raycaster hits <span class="inline-code">Model</span> bounds AABBs rather than glTF triangles; <span class="inline-code">three-mesh-bvh</span> builds client-side triangle BVHs on arbitrary loaded meshes.
							</td>
						</tr>
						<tr>
							<th scope="row">Path tracing &amp; WebXR</th>
							<td>Opt-in WebGPU path tracer (<span class="inline-code">scene.PathTracerConfig</span>) and <span class="inline-code">scene.XR</span> VR/AR sessions</td>
							<td>
								The GoSX path tracer does not sample texture maps, and <span class="inline-code">scene.XR</span> is tested with simulated devices, not yet with a headset. three.js offers <span class="inline-code">three-gpu-pathtracer</span> and full WebXR controller/hand-tracking support.
							</td>
						</tr>
					</tbody>
				</table>
			</div>
		</section>
		<section id="bytes">
			<h2>The Byte Comparison</h2>
			<p>
				Scene3D is delivered as capability-selected runtime chunks. The core mount, selected renderer (WebGPU or on-demand WebGL2), glTF/Meshopt worker decode, animation graph, compute, decompression, and post-FX modules do not all have to arrive on every route or every browser.
			</p>
			<p>
				For a release comparison, measure the exact GoSX route with the build manifest and Ouroboros receipt, then compare it with the exact three.js imports and application framework you would ship.
			</p>
			<ul>
				<li>
					Measure the whole shipped route on both sides. A GoSX route includes routing, islands, signals, hubs, forms, and text layout; a three.js application adds its chosen UI and state framework separately.
				</li>
				<li>
					Scene declaration itself ships no JavaScript. The scene lowers to wire data (and optionally quantized buffers or binary command rings), whereas three.js scene construction is executable JS code.
				</li>
			</ul>
			<p>
				If your only goal is a small standalone 3D canvas on an otherwise static HTML page with zero Go toolchain, three.js remains lighter and faster to drop in.
			</p>
		</section>
		<section id="gosx-leads">
			<h2>Integrated in GoSX</h2>
			<p>
				These pieces ship with Scene3D and the GoSX runtime rather than coming from third-party examples. They matter most when the scene shares state with the rest of a Go application. Try them in <a href="/demos/beacon" data-gosx-link="true">Blackglass Coast</a> and the <a href="/docs/guides/smoke" data-gosx-link="true">smoke simulation guide</a> before designing around any single item.
			</p>
			<ul>
				<li>
					<strong>Declarative WebGPU <span class="inline-code">RenderGraph</span> DAG + resource aliasing.</strong>
					<span class="inline-code">scene.RenderGraph</span> and <span class="inline-code">CompileRenderGraph</span> validate pass dependencies, prune unreachable passes, and alias non-overlapping transient targets into pooled <span class="inline-code">AliasedSlot</span> GPU textures automatically.
				</li>
				<li>
					<strong>3D froxel volumetrics &amp; clustered many-lights.</strong>
					<span class="inline-code">VolumetricFogConfig</span> (<span class="inline-code">BuildVolumetricRenderGraph</span>) drives a temporal 3D froxel frustum grid for volumetric fog and god-rays, while <span class="inline-code">FeatureManyLights</span> (<span class="inline-code">Environment.ClusteredLighting</span>) scales scene lighting past 8 lights alongside quadtree <span class="inline-code">ShadowAtlasAllocator</span> tiling.
				</li>
				<li>
					<strong>Full extended PBR lobes &amp; post-FX parity.</strong>
					<span class="inline-code">StandardMaterial</span> ships dispersion, anisotropy (with rotation and map), iridescence (IOR and thickness range), clearcoat (roughness and normal maps), sheen (color, roughness, and maps), volume transmission with Beer-Lambert absorption, GTAO, SSR, AMD FidelityFX RCAS (<span class="inline-code">Sharpen</span>), WBOIT, and <span class="inline-code">TAA</span> temporal upscaling (<span class="inline-code">FeatureTemporalUpscale</span>).
				</li>
				<li>
					<strong><span class="inline-code">GoSXMipChain</span> BC7 mip streaming &amp; Elio <span class="inline-code">ComputeGraph</span>.</strong>
					<span class="inline-code">FeatureMipStreaming</span> splits BC7 KTX2 chains into hash-linked preview and refinement containers, while <span class="inline-code">scene.ComputeGraph</span> executes Elio compute graphs ahead of rendering and exposes live textures and buffers via <span class="inline-code">gosx:elio:&lt;graph&gt;:&lt;export&gt;</span>.
				</li>
				<li>
					<strong>Selena Surface v2 &amp; <span class="inline-code">selenaDisplace</span>.</strong>
					Author one typed <span class="inline-code">.sel</span> material with <span class="inline-code">SelenaSurfaceABIv2</span> Wave B lobes and optional <span class="inline-code">selenaDisplace</span> vertex displacement; <span class="inline-code">gosx build</span> emits WGSL, GLSL, and binding descriptors at build time with zero parser cost in browser WASM.
				</li>
				<li>
					<strong>Zero-copy binary command ring &amp; WebGL2 VAO/UBO turbo.</strong>
					<span class="inline-code">engine.Ring</span> and <span class="inline-code">scene.CommandRing</span> pass 80-byte fixed-stride records over <span class="inline-code">SharedArrayBuffer</span> or transferred <span class="inline-code">ArrayBuffer</span>s from Web Workers, while WebGL2 accelerates draws with a 1,024-entry VAO cache, <span class="inline-code">std140</span> Frame/Material UBOs, and <span class="inline-code">WEBGL_multi_draw</span> batching.
				</li>
				<li>
					<strong>Server-authored SSR/WASM, deterministic Go physics/animation, &amp; GPU-free CI.</strong>
					Authors share one Go model across server rendering, deterministic physics/FK/IK (<span class="inline-code">motion/animgraph</span>), CSS custom-property scene state, server-computed <span class="inline-code">BackendCaps</span> verdicts, and browser-free <span class="inline-code">scene/preview</span> + <span class="inline-code">scene/harness</span> SHA-256 golden checks.
				</li>
			</ul>
		</section>
		<section id="threejs-leads">
			<h2>Where three.js fits naturally</h2>
			<p>
				Scene3D has clear limits here, and naming them early saves a rewrite. The areas below are where a JavaScript-first team may feel at home fastest.
			</p>
			<ul>
				<li>
					<strong>Third-party ecosystem and community addons.</strong>
					<span class="inline-code">three/addons</span>, <span class="inline-code">three-mesh-bvh</span>, <span class="inline-code">react-three-fiber</span> and <span class="inline-code">drei</span> give JavaScript teams familiar assembly points that Scene3D does not aim to mirror.
				</li>
				<li>
					<strong>A path tracer through addons.</strong>
					Projects such as <span class="inline-code">three-gpu-pathtracer</span> add interactive progressive path tracing in the browser. Scene3D has its own opt-in path tracer (<span class="inline-code">scene.PathTracerConfig</span>), with narrower limits: WebGPU only, flat material values without texture maps, at most 64 lights, and a browser test that checks only that it changes the picture.
				</li>
				<li>
					<strong>Visual and programmatic node-graph shader authoring (TSL).</strong>
					Three.js Shading Language (TSL) and <span class="inline-code">NodeMaterial</span> let JavaScript authors compose shader graphs dynamically in code or node editors. GoSX authors shaders as typed <span class="inline-code">.sel</span> source files compiled to WGSL/GLSL via Selena.
				</li>
				<li>
					<strong>Zero-install pure-JS quickstart without a Go toolchain.</strong>
					three.js works from a single HTML file with an import map or <span class="inline-code">npm install three</span>. Scene3D is built around the Go compiler and <span class="inline-code">gosx</span> CLI workflow.
				</li>
				<li>
					<strong>Non-glTF formats and headset-tested WebXR.</strong>
					three.js reads formats beyond glTF depending on the loader you choose, and it supports WebXR sessions. Scene3D reads glTF 2.0 and GLB, including meshopt, Draco and KTX2 compression (the last two need decoder files that you serve), but it has no FBX, OBJ or USDZ mesh loader. Its <span class="inline-code">scene.XR</span> sessions are tested with simulated devices, not yet with a headset.
				</li>
			</ul>
		</section>
		<section id="choosing">
			<h2>Choosing Between Them</h2>
			<h3>Choose three.js when</h3>
			<ul>
				<li>
					You want a zero-install pure-JS setup without adopting a Go toolchain.
				</li>
				<li>
					You depend on <span class="inline-code">three/addons</span>, <span class="inline-code">three-mesh-bvh</span>, <span class="inline-code">three-gpu-pathtracer</span>, <span class="inline-code">react-three-fiber</span>, or TSL node-graph shader tooling.
				</li>
				<li>
					You need WebXR that is proven on headsets, or non-glTF mesh loaders (FBX, OBJ, USDZ).
				</li>
				<li>
					The 3D canvas is an isolated widget on an otherwise static page and raw standalone bundle size decides.
				</li>
			</ul>
			<h3>Choose GoSX Scene3D when</h3>
			<ul>
				<li>
					Your application already runs on Go and you want server-authored SSR, WASM islands, hubs, and deterministic physics/animation in one typed language.
				</li>
				<li>
					You want a declarative WebGPU <span class="inline-code">RenderGraph</span>, 3D froxel volumetrics, clustered lights, GPU-driven culling, <span class="inline-code">GoSXMipChain</span> streaming, Elio <span class="inline-code">ComputeGraph</span>, and Selena Surface v2 shaders out of the box, with a WebGL2 fallback for part of that list.
				</li>
				<li>
					You drive real-time worker simulations over a zero-copy <span class="inline-code">CommandRing</span> or bind scene state to CSS custom properties and signals.
				</li>
				<li>
					You need server-checked capability verdicts, GPU memory caps and deterministic visual checks without a browser or GPU.
				</li>
				<li>
					Try the <a href="/demos/beacon" data-gosx-link="true">Blackglass Coast demo</a> and read <a href="/docs/scene3d-performance" data-gosx-link="true">Scene3D performance</a> to judge phone fit before committing a project.
				</li>
			</ul>
			<h3>Neither is a drop-in for the other</h3>
			<p>
				Do not plan a mechanical line-by-line port in either direction. While <span class="inline-code">scene.Group</span> now supports inherited <span class="inline-code">Scale</span> (see <a href="/docs/scene3d#no-hierarchical-scale" data-gosx-link="true">Hierarchical and Leaf Scale</a>), the programming model differs fundamentally:
			</p>
			<ul>
				<li>
					<strong>Declaration, not imperative mutation.</strong>
					A three.js scene is imperative code that constructs and mutates objects on the client. A Scene3D scene is a typed value produced in Go; per-frame updates become declarative fields, signal bindings, CSS transitions, <span class="inline-code">DiffCommands</span> patches, or fixed-stride <span class="inline-code">CommandRing</span> records.
				</li>
			</ul>
		</section>
	</div>
}
