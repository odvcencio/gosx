package docs

import ui "../../ui"

func Page() Node {
	return <div>
		<section id="scene-graph">
			<h2>Scene graph</h2>
			<p>
				Describe the camera, lights, meshes and materials in Go. The server converts that scene into a compact
				representation for the browser. Scene3D chooses a renderer based on the features the scene needs and
				the device supports.
			</p>
			<p>
				Follow a changing scene from simulation to pixels. In
				<a href="/docs/guides/smoke" data-gosx-link="true">Simulate smoke</a>,
				a Go solver feeds a density texture to a Selena shader. In
				<a href="/docs/guides/deformables" data-gosx-link="true">Cloth and contact</a>,
				WebGPU updates the mesh as it hits a moving collider.
			</p>
			<p>
				See <a href="/docs/scene3d-performance" data-gosx-link="true">Scene3D performance</a>
				for asset loading, render passes and resolution limits on phones. For a comparison of rendering and authoring features, read
				<a href="/docs/scene3d-vs-threejs" data-gosx-link="true">Scene3D vs three.js</a>.
			</p>
			<p>Start with <span class="inline-code">scene.Props</span>. Its fields cover the following parts of a scene.</p>
			<ul>
				<li>
					canvas size, background, and responsiveness;
				</li>
				<li>camera and controls;</li>
				<li>
					environment, post effects, and shadow policy;
				</li>
				<li>physics, audio, and the quality ladder;</li>
				<li>
					signal bindings and backend preferences;
				</li>
				<li>
					the root
					<span class="inline-code">scene.Graph</span>
					.
				</li>
			</ul>
			{CodeBlock("go", data.sample001)}
			<p>
				Return the props from a route loader, then spread them into the
				<span class="inline-code">Scene3D</span>
				component.
			</p>
			{CodeBlock("go", data.sample002)}
			{CodeBlock("gosx", data.sample003)}
			<p>
				Set
				<span class="inline-code">AriaLabel</span>
				on every scene. The canvas carries it as an accessible name. Set
				<span class="inline-code">UnsupportedMessage</span>
				to control the text a browser sees when no backend can draw the scene.
			</p>
			<p>
				The live demo below is the scene in
				<span class="inline-code">app/docs/scene3d/program.go</span>
				. Drag to orbit. Scroll to zoom.
			</p>
		</section>
		<section id="scene3d-demo" class="scene3d-demo-well" aria-label="PBR demo scene">
			<Scene3D {...data.demoScene} />
		</section>
		<section id="experiences">
			<h2>Interactive Experiences</h2>
			<p>Author controls in GoSX islands with typed shared signals. Scene3D owns the camera, simulation, environmental clock, and input lifecycle. Selecting a view or changing the light preserves the mounted world.</p>
			{CodeBlock("go", data.sample051)}
			<p><span class="inline-code">DayCycle</span> advances a physical sky over 18 minutes by default. It pauses with the scene clock. It keeps what the scene authored: sky turbidity, Rayleigh, fog colour, the sun light's colour and the volumetric fog's sun are the noon values, and sky and environment intensity multiply the day's curve. Without a physical sky it still moves the lights. Its seeded weather changes cloud coverage and haze; it does not simulate rain or rebuild the environment map. The cloud scattering source is Selena and compiles for both WebGPU and WebGL.</p>
			<p>Set <span class="inline-code">NightLightID</span> to an existing directional light to illuminate the world after sunset. Scene3D moves it opposite the sun and fades its intensity at dawn; its color and shadows remain authored in Go. <span class="inline-code">NightEnvIntensity</span> sets the ambient floor so paths and controls remain readable.</p>
			<p><span class="inline-code">Optics</span> publishes bearings and surveyed landmarks. <span class="inline-code">Presentation</span> accepts typed viewpoint and lighting requests. <span class="inline-code">Exploration</span> records discoveries, plays authored synth cues, and can retain a pocket surface when it is put away.</p>
			<p>For a larger world, serve <span class="inline-code">scene.Experience.GoSXProps()</span> as same-origin JSON and set <span class="inline-code">ExperienceRef</span>. The descriptor loads before controls mount and is limited to 128 KiB. The experience runtime loads only when a scene requests these constructs.</p>
			<p>The optional <span class="inline-code">gameboy.Player</span> construct owns its emulator, audio, input, and checkpoints. Install its assets with <span class="inline-code">gameboy.Install(app)</span>. Cartridge files remain application data and are not included in the framework.</p>
			<p>Explore these constructs in <a href="/demos/beacon" data-gosx-link="true">Blackglass Coast</a>, whose application interactions are authored in Go and GSX.</p>
		</section>
		<section id="no-hierarchical-scale">
			<h2>Hierarchical and Leaf Scale</h2>
			<div class="scene3d-warning" role="note">
				<p class="scene3d-warning__title">
					<span class="inline-code">scene.Group.Scale</span> propagates as an exact affine transform; leaf scales stay local.
				</p>
				<p>
					<span class="inline-code">scene.Group</span> carries an optional <span class="inline-code">Scale</span> field (zero components default to unit scale). Non-uniform parent scale is preserved as an exact affine matrix so rotated children may carry shear, and lit shaders shade with the determinant-signed inverse-transpose normal and matching face winding.
				</p>
			</div>
			<p>
				<span class="inline-code">Mesh.Scale</span>,
				<span class="inline-code">Model.Scale</span>, and
				<span class="inline-code">MeshInstance.Scale</span>
				are leaf scales. Each one scales only that node's own geometry and stops there. Prefer leaf scales when you want to avoid introducing shear into rotated child subtrees.
			</p>
			<p>
				Note on the legacy snippet below (whose comment predates <span class="inline-code">Group.Scale</span>): it demonstrates the leaf-scale pattern directly on child meshes.
			</p>
			{CodeBlock("go", data.sample004)}
		</section>
		<section id="backends">
			<h2>Backends and Capability Verdicts</h2>
			<p>
				Four renderers exist. Three of them draw browser frames. One does not.
			</p>
			<ul>
				<li>
					<span class="inline-code">WebGPU (JavaScript)</span>
					— the primary browser path. It owns compute particles, GPU instance culling, and the true GPU pick.
				</li>
				<li>
					<span class="inline-code">WebGL2 (JavaScript)</span>
					— the lazily loaded GPU fallback. The server verdict can select it first when it is the faithful available backend.
				</li>
				<li>
					<span class="inline-code">canvas2d (JavaScript)</span>
					— the last resort. It draws a flat approximation.
				</li>
				<li>
					<span class="inline-code">Go WebGPU (render/bundle)</span>
					— the desktop renderer plus a headless test oracle. It renders no browser frames by design.
				</li>
			</ul>
			<h3>The WebGL chunk loads on demand</h3>
			<p>
				The WebGL backend ships as a separate feature chunk. A page that settles on WebGPU does not need to fetch it during the initial mount. Read the build manifest and current Ouroboros receipt for byte totals; the documentation does not pin a historical bundle measurement.
			</p>
			<p>
				The runtime fetches the WebGL chunk when the capability verdict, author preference, or a WebGPU failure needs it. Canvas2D remains available only when the scene verdict permits that approximation.
			</p>
			<h3>The server computes the verdict</h3>
			<p>
				<span class="inline-code">scene/capability</span>
				is the single source of truth for which backend can draw a feature faithfully. Go collects the features a scene uses, computes a
				<span class="inline-code">BackendCaps</span>
				verdict, and ships it on the wire. The client obeys the verdict. A scene a backend cannot render faithfully gets diverted, not drawn wrong.
			</p>
			<p>
				Two outcomes exist per feature and backend. A required feature that a backend lacks
				<em>excludes</em>
				that backend. An optional feature that a backend lacks
				<em>degrades</em>
				it, and the reason ships with the verdict.
			</p>
			<div class="scene3d-table-wrap" tabindex="0">
				<table class="scene3d-matrix">
					<caption>
						Every row of the
						<span class="inline-code">scene/capability</span>
						matrix, plus the default policy. A feature absent from the matrix is supported everywhere.
					</caption>
					<thead>
						<tr>
							<th scope="col">Feature</th>
							<th scope="col">WebGPU</th>
							<th scope="col">WebGL2</th>
							<th scope="col">Canvas2D</th>
							<th scope="col">Required</th>
						</tr>
					</thead>
					<tbody>
						<tr>
							<th scope="row">skinning</th>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
							<td>yes</td>
						</tr>
						<tr>
							<th scope="row">gpu-picking</th>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
							<td>yes</td>
						</tr>
						<tr>
							<th scope="row">water-simulation</th>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
							<td>yes</td>
						</tr>
						<tr>
							<th scope="row">water-object-texture-pass</th>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
							<td>yes</td>
						</tr>
						<tr>
							<th scope="row">water-object-mesh-shadow-pass</th>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">compute-particles</th>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">gpu-cull</th>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">path-tracing</th>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">global-illumination</th>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">gpu-bvh</th>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">environment-map</th>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">ibl</th>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">environment-probes</th>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">clustered-lighting</th>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">line-dashed</th>
							<td>yes</td>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">sky-environment</th>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">sky-gradient</th>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">sky-physical</th>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">transmission</th>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">ocean</th>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">rect-area-light</th>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">rect-area-specular</th>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">light-probe-sh</th>
							<td>yes</td>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">many-lights</th>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">temporal-upscale</th>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">mip-streaming</th>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">elio-vfx</th>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
							<td>no</td>
						</tr>
						<tr>
							<th scope="row">virtual-shadow-maps</th>
							<td>yes</td>
							<td>no</td>
							<td>no</td>
							<td>no</td>
						</tr>
					</tbody>
				</table>
			</div>
			<p>
				Read the table plainly. The legacy environment-map path is present on both GPU backends. Prepared split-sum IBL is supported on both GPU backends. WebGL2 stores shadow cascades in depth texture arrays so that the PBR shader fits the minimum 16 fragment texture units, and the renderer adds a VAO/UBO turbo path plus parity passes for Extended PBR, GTAO, SSR, Shadow Atlas, RCAS, and WBOIT. <span class="inline-code">many-lights</span>, <span class="inline-code">temporal-upscale</span> (<span class="inline-code">TAA.Upscale</span>), and <span class="inline-code">mip-streaming</span> (<span class="inline-code">GoSXMipChain</span> BC7 mip streaming) are WebGPU-only capabilities, and so are <span class="inline-code">elio-vfx</span> (<span class="inline-code">Environment.ElioVFX</span>, which needs compute shaders) and <span class="inline-code">virtual-shadow-maps</span> (WebGL2 draws ordinary shadow maps). Compute particles degrade to a CPU mirror on WebGL2. Dashed-line styling is not faithful on either GPU backend; Canvas2D is the backend that implements the dash pattern. Skinning, water simulation, and GPU picking exclude Canvas2D.
			</p>
			<h3>Gate a scene to WebGPU on purpose</h3>
			<p>
				<span class="inline-code">RequiredCapabilities</span>
				gates the scene at mount time. The WebGPU probe negotiates optional adapter features, required features, and device limits before it reports success.
			</p>
			{CodeBlock("go", data.sample005)}
			{CodeBlock("gosx", data.sample006)}
			<p>
				<span class="inline-code">Capabilities</span>
				describes the surface capability set used for runtime planning;
				<span class="inline-code">RequiredCapabilities</span>
				is the fail-closed browser gate. Do not use the broader set as a substitute for requirements.
			</p>
			<p>
				<span class="inline-code">PreferWebGPU</span>
				,
				<span class="inline-code">PreferWebGL</span>
				,
				<span class="inline-code">ForceWebGL</span>
				, and
				<span class="inline-code">PreferCanvas</span>
				steer backend selection. Use them to reproduce a path in development.
				<span class="inline-code">RequireWebGL</span>
				is different: it contributes hard
				<span class="inline-code">canvas</span>
				and
				<span class="inline-code">webgl</span>
				requirements and removes Canvas2D fallback.
			</p>
		</section>
		<section id="camera-controls">
			<h2>Camera and Controls</h2>
			<p>
				<span class="inline-code">scene.PerspectiveCamera</span>
				sets the initial view.
				<span class="inline-code">Props.OrthographicCamera</span>
				replaces it for computer-aided design (CAD), editor, and flat views. A camera without a position stands at Z 6. Set
				<span class="inline-code">TransitionMS</span>
				above zero on a camera you update later and the page eases to the new pose over that many milliseconds instead of cutting.
				A newer camera replaces a move in progress, starting from the pose on screen, and the viewer's drag, wheel, key, pinch or pan ends it. Viewers who ask for reduced motion get a cut,
				and so does a change between perspective and orthographic. Set it to zero on a camera you send every frame.
			</p>
			{CodeBlock("go", data.sample007)}
			<p>
				Three control modes exist. Omit
				<span class="inline-code">Controls</span>
				for a fixed camera.
			</p>
			<ul>
				<li>
					<span class="inline-code">scene.ControlOrbit</span>
					— pointer-drag orbit and wheel zoom around
					<span class="inline-code">ControlTarget</span>
					.
				</li>
				<li>
					<span class="inline-code">scene.ControlFirstPerson</span>
					— horizon-locked look with WASD movement.
				</li>
				<li>
					<span class="inline-code">scene.ControlFly</span>
					— free-flight look and movement, pitch included.
				</li>
			</ul>
			{CodeBlock("go", data.sample008)}
			<h3>Drive the camera from a signal</h3>
			<p>
				Four signal bindings let other parts of the page read and write scene state without app JavaScript.
			</p>
			<ul>
				<li>
					<span class="inline-code">CameraInputSignal</span>
					— the engine applies the camera from this signal. Use it for follow cameras.
				</li>
				<li>
					<span class="inline-code">CameraOutputSignal</span>
					— the engine publishes the camera on change.
				</li>
				<li>
					<span class="inline-code">CursorOutputSignal</span>
					— the engine publishes the normalized pointer position over the canvas, both axes in the range 0 to 1.
				</li>
				<li>
					<span class="inline-code">SelectionInputSignal</span>
					— bidirectional. The engine outlines the named object and writes its own viewport picks back.
				</li>
			</ul>
		</section>
		<section id="geometry">
			<h2>Geometry</h2>
			<p>
				Ten types implement
				<span class="inline-code">scene.Geometry</span>
				. Five Go constructors—<span class="inline-code">scene.PolygonGeometry</span>, <span class="inline-code">scene.CapsuleGeometry</span>, <span class="inline-code">scene.LatheGeometry</span>, <span class="inline-code">scene.TubeGeometry</span>, and <span class="inline-code">scene.ParametricGeometry</span>—build indexed <span class="inline-code">BufferGeometry</span> shapes in pure Go.
			</p>
			<div class="scene3d-geometry-grid">
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">CubeGeometry</span>
					<span class="scene3d-geometry-fields">Size</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">BoxGeometry</span>
					<span class="scene3d-geometry-fields">Width, Height, Depth</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">PlaneGeometry</span>
					<span class="scene3d-geometry-fields">Width, Height</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">PyramidGeometry</span>
					<span class="scene3d-geometry-fields">Width, Height, Depth</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">SphereGeometry</span>
					<span class="scene3d-geometry-fields">Radius, Segments</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">CylinderGeometry</span>
					<span class="scene3d-geometry-fields">
						RadiusTop, RadiusBottom, Height, Segments
					</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">TorusGeometry</span>
					<span class="scene3d-geometry-fields">
						Radius, Tube, RadialSegments, TubularSegments
					</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">TorusKnotGeometry</span>
					<span class="scene3d-geometry-fields">
						Radius, Tube, RadialSegments, TubularSegments
					</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">LinesGeometry</span>
					<span class="scene3d-geometry-fields">Points, Segments, Width</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">BufferGeometry</span>
					<span class="scene3d-geometry-fields">Positions, Normals, UVs, Indices</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">PolygonGeometry()</span>
					<span class="scene3d-geometry-fields">polygon, holes, y</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">CapsuleGeometry()</span>
					<span class="scene3d-geometry-fields">Radius, Length, CapSegments, RadialSegments</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">LatheGeometry()</span>
					<span class="scene3d-geometry-fields">profile, segments, phiStart, phiLength</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">TubeGeometry()</span>
					<span class="scene3d-geometry-fields">path, Radius, RadialSegments, Closed</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">ParametricGeometry()</span>
					<span class="scene3d-geometry-fields">surface(u, v), slices, stacks</span>
				</div>
			</div>
			<p>
				There is no cone type. A cone is a
				<span class="inline-code">CylinderGeometry</span>
				with
				<span class="inline-code">RadiusTop: 0</span>
				.
			</p>
			<h3>BufferGeometry</h3>
			<p>
				<span class="inline-code">BufferGeometry</span>
				carries raw triangle data: flat position and normal triples, flat texture-coordinate pairs, and optional indices. Use it for output from constructive solid geometry (CSG), a tessellator, or your own mesh generator. Indexed data expands into a flat triangle list at lowering time.
			</p>
			<h3>PolygonGeometry</h3>
			<p>
				<span class="inline-code">
					scene.PolygonGeometry(polygon, holes, y)
				</span>
				triangulates a 2D outline with holes and returns a
				<span class="inline-code">BufferGeometry</span>
				lying flat in the XZ plane at height
				<span class="inline-code">y</span>
				. It uses
				<span class="inline-code">scene/earcut</span>
				, a pure-Go port of mapbox/earcut. Normals point straight up. Texture coordinates are omitted; derive them from the positions if you need them.
			</p>
			{CodeBlock("go", data.sample009)}
			{CodeBlock("go", data.sample010)}
		</section>
		<section id="materials">
			<h2>Materials</h2>
			<p>
				Nine material types implement
				<span class="inline-code">scene.Material</span>
				.
			</p>
			<h3>StandardMaterial</h3>
			<p>
				<span class="inline-code">scene.StandardMaterial</span>
				is the energy-conserving PBR material. Beyond base roughness/metalness, normal, occlusion, and emissive maps (<span class="inline-code">EmissiveColor</span>, <span class="inline-code">Emissive</span>, <span class="inline-code">EmissiveMap</span>, <span class="inline-code">SpecularAA</span>), the material supports the full extended physical PBR lobe set on both WebGPU and WebGL2:
			</p>
			<ul>
				<li>
					<strong>Clearcoat:</strong> <span class="inline-code">Clearcoat</span>, <span class="inline-code">ClearcoatRoughness</span>, <span class="inline-code">ClearcoatRoughnessMap</span>, <span class="inline-code">ClearcoatNormalMap</span>, <span class="inline-code">ClearcoatNormalScale</span>.
				</li>
				<li>
					<strong>Sheen:</strong> <span class="inline-code">Sheen</span>, <span class="inline-code">SheenColor</span>, <span class="inline-code">SheenRoughness</span>, <span class="inline-code">SheenColorMap</span>, <span class="inline-code">SheenRoughnessMap</span>.
				</li>
				<li>
					<strong>Transmission, Volume &amp; Dispersion:</strong> <span class="inline-code">Transmission</span>, <span class="inline-code">TransmissionMap</span>, <span class="inline-code">Dispersion</span>, <span class="inline-code">IOR</span>, <span class="inline-code">Thickness</span>, <span class="inline-code">ThicknessMap</span>, <span class="inline-code">AttenuationDistance</span>, <span class="inline-code">AttenuationColor</span>.
				</li>
				<li>
					<strong>Iridescence:</strong> <span class="inline-code">Iridescence</span>, <span class="inline-code">IridescenceIOR</span>, <span class="inline-code">IridescenceThicknessMin</span>, <span class="inline-code">IridescenceThicknessMax</span>, <span class="inline-code">IridescenceThicknessMap</span>.
				</li>
				<li>
					<strong>Anisotropy &amp; Specular:</strong> <span class="inline-code">Anisotropy</span> (-1..1), <span class="inline-code">AnisotropyRotation</span>, <span class="inline-code">AnisotropyMap</span>, <span class="inline-code">SpecularIntensity</span>, <span class="inline-code">SpecularColor</span>.
				</li>
			</ul>
			{CodeBlock("go", data.sample011)}
			<h3>Style presets</h3>
			<p>
				Five presets share the
				<span class="inline-code">scene.MaterialStyle</span>
				field set: Color, Texture, Opacity, Emissive, BlendMode, RenderPass, Wireframe, and DoubleSided. Use
				<span class="inline-code">scene.Float</span>
				and
				<span class="inline-code">scene.Bool</span>
				for the pointer fields.
			</p>
			{CodeBlock("go", data.sample012)}
			<h3>Line materials</h3>
			<p>
				<span class="inline-code">LineBasicMaterial</span>
				and
				<span class="inline-code">LineDashedMaterial</span>
				embed
				<span class="inline-code">MaterialStyle</span>
				, so a composite literal needs the embedded field by name. WebGPU, WebGL2 and Canvas2D draw the dash pattern. Dash and gap sizes are CSS pixels on screen.
			</p>
			{CodeBlock("go", data.sample013)}
			<h3>Render passes and blending</h3>
			<p>
				<span class="inline-code">BlendMode</span>
				selects the blend equation:
				<span class="inline-code">BlendOpaque</span>
				,
				<span class="inline-code">BlendAlpha</span>
				, or
				<span class="inline-code">BlendAdditive</span>
				.
				<span class="inline-code">RenderPass</span>
				selects the draw bucket:
				<span class="inline-code">RenderOpaque</span>
				,
				<span class="inline-code">RenderAlpha</span>
				, or
				<span class="inline-code">RenderAdditive</span>
				. Set both when you want an additive glow that still sorts correctly.
			</p>
			<h3>Animate a material uniform</h3>
			<p>
				<span class="inline-code">Mesh.MaterialAnims</span>
				drives one material uniform per entry. Each entry either carries keyframes, or replaces them with a spring or an oscillator. Material tracks ship in their own wire program, so they route independently from transform motion.
			</p>
			{CodeBlock("go", data.sample014)}
		</section>
		<section id="selena">
			<h2>Selena Shaders</h2>
			<p>
				Selena is the default shader authoring language for Scene3D. You write one
				<span class="inline-code">.sel</span>
				file. The compiler then emits three artifacts:
			</p>
			<ul>
				<li>
					WebGPU Shading Language (WGSL) for the WebGPU path;
				</li>
				<li>
					OpenGL Shading Language (GLSL) for the WebGL path;
				</li>
				<li>
					a backend-agnostic binding descriptor that wires uniforms and textures.
				</li>
			</ul>
			<p>
				Five entry points exist, one per surface kind.
			</p>
			<ul>
				<li>
					<span class="inline-code">scene.CompileSelenaMaterial</span>
					— a mesh surface. Attach the result as a
					<span class="inline-code">Mesh.Material</span>
					.
				</li>
				<li>
					<span class="inline-code">scene.CompileSelenaPoints</span>
					— a points layer. Attach it as
					<span class="inline-code">Points.Material</span>
					.
				</li>
				<li>
					<span class="inline-code">scene.CompileSelenaParticleRender</span>
					— the draw pass of a compute particle system.
				</li>
				<li>
					<span class="inline-code">scene.CompileSelenaPost</span>
					— a full-screen post pass. Attach it to a
					<span class="inline-code">scene.CustomPost</span>
					effect.
				</li>
				<li>
					<span class="inline-code">scene.CompileSelenaBundle</span>
					— many named materials from one source, parsed once.
				</li>
			</ul>
			{CodeBlock("go", data.sample015)}
			<p>
				<span class="inline-code">scene.SelenaUniforms</span>
				converts a typed Go struct into the host uniform map. A shader parameter rename then fails at the call site instead of doing nothing in silence. Field names resolve in order: the
				<span class="inline-code">selena</span>
				struct tag, then the
				<span class="inline-code">json</span>
				struct tag, then a lower-camel form of the Go field name.
			</p>
			{CodeBlock("go", data.sample016)}
			<p>
				<span class="inline-code">scene.CustomMaterial</span>
				is the transport underneath. It embeds
				<span class="inline-code">StandardMaterial</span>
				and adds the shader payload, so you can hand-write WGSL and GLSL hooks when you do not want Selena. A hook changes the position, normal and UV of a vertex, or the color and opacity of a pixel, on top of the standard material. The Selena guide lists the four function signatures.
			</p>
			{CodeBlock("go", data.sample017)}
			<p>
				A custom material narrows the capability verdict. The resolver reads which shader sources the material actually carries. WGSL only serves WebGPU. GLSL only serves WebGL. Ship both, or accept that one backend drops out.
			</p>
			<h3>Compile at build time</h3>
			<p>
				Browser code loads Selena materials from artifact files instead of compiling them.
				<span class="inline-code">gosx build</span>
				writes
				<span class="inline-code">rock.sel.json</span>
				next to
				<span class="inline-code">rock.sel</span>
				; embed it and pass it to
				<span class="inline-code">scene.DecodeSelenaArtifact</span>
				and
				<span class="inline-code">scene.MaterialFromSelenaArtifact</span>
				. The compile functions above are not in js/wasm builds, which keeps the Selena parser and tree-sitter out of the browser module.
				<span class="inline-code">gosx selena check</span>
				fails when an artifact no longer matches its source.
			</p>
			<h3>Scene lighting</h3>
			<p>
				A Selena mesh material reads every scene light, both shadow slots with their cascades, and fog by declaring the engine inputs
				<span class="inline-code">lights</span>
				,
				<span class="inline-code">shadowMap0</span>
				,
				<span class="inline-code">fog</span>
				and the rest in its
				<span class="inline-code">context</span>
				block. The Selena
				<span class="inline-code">lighting</span>
				module does the per-light math. WebGL2 provides up to four cascades per slot; WebGPU provides one, and the same compiled material uses more when the renderer provides them.
			</p>
			<h3>Selena Surface v2 &amp; <span class="inline-code">selenaDisplace</span></h3>
			<p>
				Selena Surface v2 (<span class="inline-code">SelenaSurfaceABIv2</span> / <span class="inline-code">selena.surface.v2</span>) expands the typed <span class="inline-code">Surface</span> hook with Wave B physical lobes (<span class="inline-code">SelenaSurfaceV2Lobes</span>: <span class="inline-code">clearcoatRoughness</span>, <span class="inline-code">sheenColor</span>, <span class="inline-code">sheenRoughness</span>, <span class="inline-code">iridescence</span>, <span class="inline-code">iridescenceIOR</span>, <span class="inline-code">iridescenceThickness</span>, <span class="inline-code">anisotropy</span>, <span class="inline-code">anisotropyRotation</span>, <span class="inline-code">dispersion</span>) shaded directly by the engine PBR pass on WebGPU and WebGL2, plus shader cache warmup via <span class="inline-code">Props.ShaderWarmup</span>. Attach optional vertex displacement (<span class="inline-code">SelenaVertexDisplacement</span>) implementing <span class="inline-code">selenaDisplace</span> to deform positions and normals in both WGSL and GLSL.
			</p>
			<h3>Elio ComputeGraph &amp; <span class="inline-code">gosx:elio:</span> resource bus</h3>
			<p>
				Attach generic compute pass graphs via <span class="inline-code">Props.ComputeGraphs</span> (<span class="inline-code">scene.ComputeGraph</span> loaded from <span class="inline-code">scene.DecodeElioArtifact</span> or precompiled modules). Both WebGPU compute and WebGL2 gather execute the graph before rendering and publish exported textures and buffers on the live resource bus as <span class="inline-code">gosx:elio:&lt;graphID&gt;:&lt;exportName&gt;</span> (<span class="inline-code">scene.ElioResourceRef</span>), ready to bind directly into Selena materials.
			</p>
		</section>
		<section id="lights">
			<h2>Lights</h2>
			<p>
				Seven light types exist, and all seven now render on WebGPU. Until recently the WebGPU backend honoured ambient and directional only; spot, hemisphere, rect-area, and light-probe all drew as point lights. That is fixed.
			</p>
			<p>
				The old hard cap of 8 lights is also gone. The light storage buffer starts at 8 entries and doubles on demand up to 256, and enabling <span class="inline-code">Environment.ClusteredLighting</span> activates <span class="inline-code">FeatureManyLights</span> view-space clustered lighting on WebGPU (falling back to forward lights on WebGL2). Past 256 lights the runtime reports the overflow instead of dropping lights in silence.
			</p>
			{CodeBlock("go", data.sample018)}
			<h3>Range, decay and area lights</h3>
			<p>
				A point or spot light falls off by the inverse square of the distance unless <span class="inline-code">Decay</span> says otherwise, and reaches any distance unless <span class="inline-code">Range</span> ends it. A <span class="inline-code">RectAreaLight</span> integrates its rectangle on WebGPU and WebGL2; <span class="inline-code">Range</span> fades it out and <span class="inline-code">Decay</span> changes how fast it dims beyond 1 unit.
			</p>
			<p>
				<span class="inline-code">Environment.AreaLights</span> adds up to 32 rect, disk and tube lights on both renderers. <span class="inline-code">CastShadow</span> takes one of the two shadow maps that directional and spot lights share, and casts from the centre of the light.
			</p>
		</section>
		<section id="shadows">
			<h2>Shadows</h2>
			<p>
				<span class="inline-code">Props.Shadows</span>
				caps how many pixels each shadow map may allocate. The zero value applies the safe default of 1024 by 1024, which is 1,048,576 pixels. A light that asks for more gets scaled down uniformly.
			</p>
			<p>
				The cap matters for memory. A light that requests 4096 with the default cap gets a 1024 map. Per-light depth memory drops from about 64 MB to about 4 MB.
			</p>
			{CodeBlock("go", data.sample019)}
			<p>
				A mesh opts in per direction. Set
				<span class="inline-code">CastShadow</span>
				to write into the map and
				<span class="inline-code">ReceiveShadow</span>
				to sample it. A ground plane usually receives without casting.
			</p>
			<div class="scene3d-warning" role="note">
				<p class="scene3d-warning__title">Two authored-order shadow-light slots.</p>
				<p>
					Without the atlas, both GPU backends admit at most two shadow-casting directional or spot lights, in scene order. A spot consumes one perspective map; a directional light uses the backend's supported cascade count and shared texture-unit budget. An unsupported spot cone half-angle of pi/2 or wider, or more than one requested spot cascade, fails validation instead of consuming a slot. A third eligible light is ignored unless <span class="inline-code">Shadows.Atlas</span> is set.
				</p>
				<p>
					Alpha cutoff also cuts the shadow: a mesh with UVs and a ready base texture, and a Selena surface material that lowers its alpha, cast the shape that is visible.
				</p>
			</div>
			<p>
				The shadow atlas is one depth texture that holds a tile for every shadow it serves, on WebGPU and WebGL2. A casting <span class="inline-code">PointLight</span> takes six tiles of 256 pixels (<span class="inline-code">ShadowSize</span> changes that), and <span class="inline-code">Shadows.Atlas</span> moves every casting light into it once more than two directional or spot lights cast. <span class="inline-code">Shadows.AtlasSize</span> (default 4096) sets its side and <span class="inline-code">Shadows.AtlasMaxPixels</span> (default: its area) caps the pixels of all tiles together.
			</p>
		</section>
		<section id="render-graph">
			<h2>WebGPU RenderGraph DAG and 3D Froxel Volumetrics</h2>
			<p>
				On WebGPU, complex multi-pass pipelines compile through a declarative <span class="inline-code">scene.RenderGraph</span> DAG (<span class="inline-code">CompileRenderGraph</span>):
			</p>
			<ul>
				<li>
					<strong>Validation, pruning, and topological ordering:</strong>
					each <span class="inline-code">RenderPassNode</span> (<span class="inline-code">render</span>, <span class="inline-code">compute</span>, or <span class="inline-code">copy</span>) declares <span class="inline-code">ResourceEdge</span> reads/writes over named <span class="inline-code">RenderTargetDesc</span> targets; unreachable passes are pruned before execution.
				</li>
				<li>
					<strong>Transient resource aliasing:</strong>
					transient 2D and 3D targets whose pass lifetimes do not overlap share pooled <span class="inline-code">AliasedSlot</span> GPU texture allocations, reducing peak VRAM across post-FX and volumetric passes.
				</li>
				<li>
					<strong>3D froxel volumetrics:</strong>
					<span class="inline-code">VolumetricFogConfig</span> (<span class="inline-code">BuildVolumetricRenderGraph</span>) configures a frustum-aligned 3D froxel grid (default 160×90×64, up to 64 volumetric local/directional lights, temporal reprojection, and god-rays) whose transient 3D volumes alias cleanly inside the RenderGraph.
				</li>
			</ul>
		</section>
		<section id="post-processing">
			<h2>Post-processing</h2>
			<p>
				<span class="inline-code">Props.PostFX</span>
				is an ordered chain. An empty chain renders straight to the canvas with no offscreen buffer. One or more effects switch the scene to a high dynamic range (HDR) offscreen target. The chain then ping-pongs between framebuffers, and the last pass blits to the canvas.
			</p>
			<p>Nineteen effect types implement <span class="inline-code">scene.PostEffect</span>:</p>
			<ul>
				<li>
					<span class="inline-code">Tonemap</span>
					— Mode selects
					<span class="inline-code">TonemapACES</span>,
					<span class="inline-code">TonemapReinhard</span>,
					<span class="inline-code">TonemapFilmic</span>,
					<span class="inline-code">TonemapAgX</span>, or
					<span class="inline-code">TonemapGT</span> (with <span class="inline-code">Contrast</span>). Exposure multiplies before the curve.
				</li>
				<li>
					<span class="inline-code">Bloom</span>
					— <span class="inline-code">Source</span> (<span class="inline-code">BloomSourceColor</span> or <span class="inline-code">BloomSourceSpecular</span> MRT), <span class="inline-code">Mode</span> (<span class="inline-code">"mip"</span> soft-knee mip chain or separable blur), <span class="inline-code">Threshold</span>, <span class="inline-code">Strength</span>, <span class="inline-code">Radius</span>, and <span class="inline-code">Scale</span>.
				</li>
				<li>
					<span class="inline-code">GTAO</span> and <span class="inline-code">SSAO</span>
					— horizon-based ground-truth ambient occlusion (<span class="inline-code">Slices</span>, <span class="inline-code">Steps</span>, <span class="inline-code">Falloff</span>, <span class="inline-code">IndirectStrength</span>, <span class="inline-code">BilateralBlur</span>; <span class="inline-code">SSAO</span> and <span class="inline-code">GTAO</span> both run horizon-based occlusion on WebGPU and WebGL2, on the share of each pixel that the ambient light lit).
				</li>
				<li>
					<span class="inline-code">SSR</span>
					— ray-marched screen-space reflections with roughness cone blur, edge fade, and IBL fallback on miss (<span class="inline-code">MaxDistance</span>, <span class="inline-code">Thickness</span>, <span class="inline-code">RoughnessLimit</span>, <span class="inline-code">MaxSteps</span>, <span class="inline-code">BinarySteps</span>).
				</li>
				<li>
					<span class="inline-code">Sharpen</span>
					— AMD FidelityFX RCAS contrast-adaptive sharpening (<span class="inline-code">Strength</span>, <span class="inline-code">Clamp</span>); place after <span class="inline-code">Tonemap</span> / <span class="inline-code">TAA</span>.
				</li>
				<li>
					<span class="inline-code">WBOIT</span>
					— opt-in Weighted-Blended Order-Independent Transparency accumulation and resolve (<span class="inline-code">WeightPower</span>, <span class="inline-code">DepthScale</span>, <span class="inline-code">Opacity</span>).
				</li>
				<li>
					<span class="inline-code">ContactShadows</span>, <span class="inline-code">GodRays</span>, <span class="inline-code">DOF</span>, <span class="inline-code">MotionBlur</span>, and <span class="inline-code">Decals</span>
					— depth-driven screen-space contact shadows, radial light shafts (from the physical sky's sun, or else the first directional light), depth of field, motion blur, and projected decals.
				</li>
				<li>
					<span class="inline-code">Environment.Optics.Glare</span>
					— lens glare around surfaces brighter than paper white, on WebGPU and WebGL2 (<span class="inline-code">GlareStrength</span>, <span class="inline-code">ChromaticGlare</span>, <span class="inline-code">AnamorphicGlare</span>). Adaptive quality drops it with the post effects, and the native Go renderer draws a bloom in its place.
				</li>
				<li>
					<span class="inline-code">ColorGrade</span>, <span class="inline-code">Vignette</span>, <span class="inline-code">Grain</span>, and <span class="inline-code">CustomPost</span>
					— colour adjustments, vignette, subtle film grain, and Selena-authored custom post passes (executed in declaration order).
				</li>
				<li>
					<span class="inline-code">FXAA</span>, <span class="inline-code">SMAA</span>, and <span class="inline-code">TAA</span>
					— spatial (<span class="inline-code">FXAA</span>, morphological <span class="inline-code">SMAA</span>) or temporal (<span class="inline-code">TAA</span>) edge anti-aliasing. Set <span class="inline-code">{"TAA{Upscale: true}"}</span> to enable <span class="inline-code">FeatureTemporalUpscale</span> reconstruction on WebGPU.
				</li>
			</ul>
			<div class="scene3d-warning" role="note">
				<p class="scene3d-warning__title">
					Post-processing keeps multisampling and supports spatial or temporal upscaling.
				</p>
				<p>
					WebGL2 draws the scene into multisampled buffers and resolves them before the post passes. WebGPU retains four-sample color rendering, resolves the nearest covered depth sample before depth-dependent effects, and supports motion-vector <span class="inline-code">TAA</span> (plus <span class="inline-code">TAA.Upscale</span>). WebGL2 provides parity passes for <span class="inline-code">GTAO</span>, <span class="inline-code">SSR</span>, <span class="inline-code">Sharpen</span> (RCAS), and <span class="inline-code">WBOIT</span>, alongside <span class="inline-code">SMAA</span>/<span class="inline-code">TAA</span>/<span class="inline-code">FXAA</span>. Expensive screen-space passes (<span class="inline-code">SSAO</span>, <span class="inline-code">GTAO</span>, <span class="inline-code">SSR</span>, <span class="inline-code">ContactShadows</span>, <span class="inline-code">TAA</span>, <span class="inline-code">SMAA</span>, <span class="inline-code">WBOIT</span>, <span class="inline-code">Sharpen</span>, volumetric fog) remain off on balanced, low, and mobile tiers unless a quality ladder explicitly admits them; <span class="inline-code">TAA</span> and <span class="inline-code">SMAA</span> become <span class="inline-code">FXAA</span> there.
				</p>
			</div>
			{CodeBlock("go", data.sample020)}
			<p>
				<span class="inline-code">MaxPixels</span>
				caps the offscreen pipeline by total backing pixels after the device pixel ratio. The zero value applies the 1080p default, which is 2,073,600 pixels. Presets run
				<span class="inline-code">PostFXMaxPixels540p</span>
				,
				<span class="inline-code">720p</span>
				,
				<span class="inline-code">1080p</span>
				,
				<span class="inline-code">1440p</span>
				, and
				<span class="inline-code">4K</span>
				. Use
				<span class="inline-code">PostFXMaxPixelsUnbounded</span>
				to opt out. Memory then scales with the display, so measure before you do.
			</p>
			<p>
				<span class="inline-code">DeferPostFX</span>
				and
				<span class="inline-code">DeferPostFXDelayMS</span>
				delay chain setup past first paint, which keeps the largest contentful paint (LCP) clean on a heavy page.
			</p>
		</section>
		<section id="animation">
			<h2>Animation</h2>
			<p>
				Three animation paths exist. Pick by what drives the motion.
			</p>
			<h3>Procedural motion on a node</h3>
			<p>
				<span class="inline-code">Spin</span>
				adds constant angular velocity.
				<span class="inline-code">Drift</span>
				adds sinusoidal translation along an axis, with
				<span class="inline-code">DriftSpeed</span>
				in cycles per second and
				<span class="inline-code">DriftPhase</span>
				as an offset from 0 to 1.
			</p>
			{CodeBlock("go", data.sample021)}
			<h3>Keyframe clips</h3>
			<p>
				<span class="inline-code">scene.AnimationClip</span>
				carries named channels. Each channel targets a node index and one property:
				<span class="inline-code">translation</span>
				,
				<span class="inline-code">rotation</span>
				, or
				<span class="inline-code">scale</span>
				. Rotation values are quaternions, so four floats per key. Interpolation is
				<span class="inline-code">LINEAR</span>
				or
				<span class="inline-code">STEP</span>
				.
			</p>
			{CodeBlock("go", data.sample022)}
			<h3>Skeletal animation from glTF</h3>
			<p>
				<span class="inline-code">scene.Model</span>
				plays a clip embedded in the asset by name. Skinning runs on both GPU backends and is a required feature, so a skinned scene never falls back to canvas2d.
			</p>
			{CodeBlock("go", data.sample023)}
			<p>
				For character pipelines, models offer <span class="inline-code">Model.MorphWeights</span> (and live updates via <span class="inline-code">PatchModelsCommand</span> sharing base geometry across instances), <span class="inline-code">Model.JointScales</span> for per-bone scaling, <span class="inline-code">Model.Attachments</span> for joint-bound gear, and <span class="inline-code">motion/animgraph</span> for layered state machines, blend spaces, <span class="inline-code">TwoBoneIK</span> (<span class="inline-code">AimEnd</span> / <span class="inline-code">PalmAxis</span>), spring bones, root-motion delta extraction, and <span class="inline-code">AnimationSeq</span> sequencing.
			</p>
		</section>
		<section id="transitions">
			<h2>Transitions and Live Updates</h2>
			<p>
				Most node types carry a
				<span class="inline-code">Transition</span>
				, an
				<span class="inline-code">InState</span>
				, an
				<span class="inline-code">OutState</span>
				, and a
				<span class="inline-code">Live</span>
				list.
				<span class="inline-code">InState</span>
				and
				<span class="inline-code">OutState</span>
				are partial prop bags of pointer fields, so an unset field means "do not change this".
			</p>
			<p>
				A node enters from its
				<span class="inline-code">InState</span>
				when the scene mounts or a command creates it, and plays to its
				<span class="inline-code">OutState</span>
				when a command removes it. Without a state, a timed phase fades the node; a light dims instead.
			</p>
			{CodeBlock("go", data.sample024)}
			<p>
				<span class="inline-code">Live</span>
				names the hub events that should re-read this node. Combine it with a hub binding in the loader, and the node updates without a page navigation.
			</p>
		</section>
		<section id="css-scene-state">
			<h2>CSS-driven Scene State</h2>
			<p>
				A Scene3D field can read a CSS custom property. Write
				<span class="inline-code">var(--scene-core-roughness, 0.4)</span>
				as the value. The client planner then reads the computed style, applies the resolved number to a cloned IR, and passes ordinary data to the renderer. A class change, a media query, or a
				<span class="inline-code">prefers-color-scheme</span>
				switch drives scene state with no authored JavaScript.
			</p>
			<p>
				The planner reads a fixed key list per record type, batched in one computed-style pass per frame.
			</p>
			<ul>
				<li>
					<strong>environment</strong>
					— ambientColor, ambientIntensity, skyColor, skyIntensity, groundColor, groundIntensity, exposure, fogColor, fogDensity.
				</li>
				<li>
					<strong>materials</strong>
					— color, opacity, emissive, roughness, metalness, clearcoat, sheen, transmission, iridescence, anisotropy, and the four texture maps.
				</li>
				<li>
					<strong>lights</strong>
					— color, groundColor, intensity, position, direction, angle, penumbra, range, decay, width, height, shadowBias, shadowSize.
				</li>
				<li>
					<strong>objects</strong>
					— the material keys plus lineWidth, position, rotation, and spin.
				</li>
				<li>
					<strong>points</strong>
					— color, size, opacity, position, rotation, spin.
				</li>
				<li>
					<strong>instancedMeshes</strong>
					— color, roughness, metalness, width, height, depth, radius.
				</li>
				<li>
					<strong>labels and sprites</strong>
					— color, background, borderColor, offsets, opacity, width, height, scale.
				</li>
				<li>
					<strong>post effects</strong>
					— threshold, intensity, radius, scale, bias, saturation, contrast, exposure, focusDistance, aperture, maxBlur.
				</li>
				<li>
					<strong>compute particles</strong>
					— the emitter transform, radius, rate, lifetime, arms, wind, scatter, and the particle material colours and sizes.
				</li>
			</ul>
			<p>
				The planner also interpolates. A custom property change reaches a record that carries an
				<span class="inline-code">Update</span>
				transition. The planner then animates from the old resolved value to the new one, over that duration and easing. It does not slam the value.
			</p>
			<p>
				Typed Go fields such as
				<span class="inline-code">StandardMaterial.Roughness</span>
				are
				<span class="inline-code">float64</span>
				, so they cannot hold the string
				<span class="inline-code">var(--x)</span>
				. Author CSS-driven values through the composable Scene3D elements, whose attributes are strings.
			</p>
			{CodeBlock("gosx", data.sample025)}
			{CodeBlock("css", data.sample026)}
			<p>
				three.js has no equivalent. This is a framework-level feature, not a library feature: it needs the same runtime to own both the document styles and the scene state.
			</p>
		</section>
		<section id="instancing">
			<h2>Instancing and Level of Detail</h2>
			<p>
				<span class="inline-code">scene.InstancedMesh</span>
				draws N copies of one geometry in one draw call. WebGPU uses instance-rate vertex buffers for the transform and colour streams. WebGL2 uses the matching instanced draw path. Both share the same IR, pass ordering, and shadow flags.
			</p>
			{CodeBlock("go", data.sample027)}
			<p>
				Rotations, Scales, and Colors are optional. Omit them and every instance takes the identity rotation, unit scale, and the material colour.
				<span class="inline-code">Attributes</span>
				carries extra named per-instance float streams, 1 to 4 numbers each, for a custom shader. A full Selena shader reads them as
				<span class="inline-code">instance</span>
				attributes on both renderers; WebGL2
				<span class="inline-code">CustomMaterial</span>
				hooks declare them with
				<span class="inline-code">in</span>.
			</p>
			<h3>GPU instance culling</h3>
			<p>
				Set
				<span class="inline-code">CullKernelWGSL</span>
				,
				<span class="inline-code">CullKernelEntry</span>
				, and
				<span class="inline-code">CullRadius</span>
				and the WebGPU runtime runs a compute pass to cull instances before drawing. The fields are additive: leave them empty and the payload is byte-identical to a plain instanced mesh. A kernel of your own runs on WebGPU only, and the verdict says so; WebGL2 culls the same batch on the CPU.
				<span class="inline-code">CullBackend</span>
				chooses where that happens:
				<span class="inline-code">webgpu</span>
				(the default),
				<span class="inline-code">cpu</span>
				or
				<span class="inline-code">none</span>.
			</p>
			<h3>GPU-driven instancing</h3>
			<p>
				Set
				<span class="inline-code">Props.GPUDriven</span>
				and the WebGPU renderer takes over every opaque
				<span class="inline-code">InstancedMesh</span>
				without an authored cull kernel. One compute dispatch culls every instance of those meshes against the camera, and one more per shadow light culls the casters. Each mesh then draws with one indirect draw that reads its instance records from a storage buffer, so per-instance colors survive the cull.
			</p>
			{CodeBlock("go", data.sample028)}
			<p>
				<span class="inline-code">Occlusion</span>
				adds two-phase hierarchical-Z occlusion culling. The main pass first draws what was visible last frame, builds a depth pyramid from that depth, then culls again and draws only what just became visible. It never drops a visible instance, and it costs one extra compute pass and one extra render pass per frame. It pays off when large occluders hide many instances.
				<span class="inline-code">ShadowCulling</span>
				defaults to true. The mode changes no pixels, so WebGL, Canvas, and the headless renderer ignore it. The mount publishes
				<span class="inline-code">data-gosx-scene3d-webgpu-gpu-driven-*</span>
				attributes: whether the path is active and why, and the owned meshes and instances. Three more count the instances that survive culling:
				<span class="inline-code">-camera-visible</span>
				,
				<span class="inline-code">-late-visible</span>
				, and
				<span class="inline-code">-shadow-casters</span>
				. They need a GPU readback, so they stay at 0 until the page sets
				<span class="inline-code">window.__gosx_scene3d_gpu_driven_readback = true</span>
				. The GPU-driven city workload on the Scene3D Bench compares it with the classic path. Transforms are detected by array identity, so replace the transforms array, or stream them with the instance stream, rather than editing one in place.
			</p>
			<h3>Instanced glTF</h3>
			<p>
				<span class="inline-code">scene.InstancedGLBMesh</span>
				loads one binary glTF file once, extracts its geometry, and draws every instance through the instanced path. Each
				<span class="inline-code">MeshInstance</span>
				carries its own position, rotation, and leaf scale.
			</p>
			{CodeBlock("go", data.sample029)}
			<h3>Discrete level of detail</h3>
			<p>
				<span class="inline-code">scene.LODGroup</span>
				swaps whole authored nodes by camera distance. Each
				<span class="inline-code">LODLevel.Distance</span>
				is the minimum distance at which that level becomes active, and the next level's distance ends it.
			</p>
			{CodeBlock("go", data.sample030)}
			<p>
				<span class="inline-code">LODGroup</span>
				swaps authored geometry.
				<span class="inline-code">Compression.LOD</span>
				swaps vertex payload precision instead. The two compose.
			</p>
		</section>
		<section id="particles">
			<h2>Points and Compute Particles</h2>
			<p>
				Two particle surfaces exist. Choose by who moves the particles.
			</p>
			<h3>Points</h3>
			<p>
				<span class="inline-code">scene.Points</span>
				draws a static or server-updated point cloud as billboards. You supply the positions. Per-particle sizes and colours are optional.
				<span class="inline-code">MinPixelSize</span>
				and
				<span class="inline-code">MaxPixelSize</span>
				clamp the screen-space footprint so distant points stay visible and near points stay sane.
			</p>
			{CodeBlock("go", data.sample031)}
			<h3>Compute particles</h3>
			<p>
				<span class="inline-code">scene.ComputeParticles</span>
				simulates on the GPU. The emitter, the force list, and the material are declarative; a WebGPU compute kernel integrates them. This is a WebGPU-only feature. A WebGL2 page keeps the scene but reports the degradation through the verdict, so gate large counts or profile the fallback.
			</p>
			{CodeBlock("go", data.sample032)}
			<p>
				Force kinds are
				<span class="inline-code">gravity</span>
				,
				<span class="inline-code">wind</span>
				,
				<span class="inline-code">turbulence</span>
				,
				<span class="inline-code">orbit</span>
				,
				<span class="inline-code">drag</span>
				, and
				<span class="inline-code">radial</span>
				.
				A <span class="inline-code">gravity</span> force without a <span class="inline-code">Direction</span> pulls down.
			</p>
			<p>
				Replace the built-in kernel with
				<span class="inline-code">ComputeWGSL</span>
				and
				<span class="inline-code">ComputeEntry</span>
				. Your kernel must match the four-binding contract: particles as read-write storage, render data as read-write storage, params as a uniform, and forces as read-only storage. Replace the draw pass with
				<span class="inline-code">RenderMaterial</span>
				, a Selena material of kind
				<span class="inline-code">particle-render</span>
				.
			</p>
		</section>
		<section id="water">
			<h2>Water Simulation</h2>
			<p>
				<span class="inline-code">scene.WaterSystem</span>
				is a GPU heightfield water simulation with pool geometry, caustics, reflection, refraction, and floating-object displacement. It runs on WebGPU first and on WebGL2 as an honest fallback. Both cells are true in the capability matrix, and water is a required feature, so a water scene never degrades to canvas2d.
			</p>
			<p>
				Five feedback compute kernels drive the surface: seed, drop, displacement, simulation, and normal. Each one is authored in Selena and compiled to WGSL, GLSL, and OpenGL ES Shading Language.
			</p>
			{CodeBlock("go", data.sample033)}
			<p>
				A floating object displaces the surface. Set
				<span class="inline-code">ObjectKind</span>
				and the object transform fields, then use
				<span class="inline-code">ObjectDisplacementSpheres</span>
				to approximate a compound shape with up to a few dozen proxy spheres.
				<span class="inline-code">ObjectDisplacementEvents</span>
				records one-shot motion segments so a splash stays correct across a frame boundary.
			</p>
			<p>
				<span class="inline-code">ObjectTextureResolutionMode</span>
				and
				<span class="inline-code">ObjectTexturePixelBudget</span>
				cap the object render-to-texture passes, and
				<span class="inline-code">Paused</span>
				and
				<span class="inline-code">FollowCamera</span>
				control the simulation loop.
			</p>
		</section>
		<section id="overlays">
			<h2>Labels, Sprites, and HTML</h2>
			<p>
				Four node types project document content from world space. All four resolve their screen position from a target object or an explicit position, and all four can occlude behind geometry.
			</p>
			<h3>Label</h3>
			<p>
				<span class="inline-code">scene.Label</span>
				projects a styled text box. It runs through the GoSX text layout engine, so it honours
				<span class="inline-code">MaxWidth</span>
				,
				<span class="inline-code">MaxLines</span>
				,
				<span class="inline-code">Overflow</span>
				,
				<span class="inline-code">WhiteSpace</span>
				, and
				<span class="inline-code">TextAlign</span>
				.
				<span class="inline-code">Collision</span>
				declares what happens when two labels overlap, and
				<span class="inline-code">Priority</span>
				breaks the tie.
			</p>
			{CodeBlock("go", data.sample034)}
			<h3>Sprite</h3>
			<p>
				<span class="inline-code">scene.Sprite</span>
				projects an image billboard.
				<span class="inline-code">Fit</span>
				controls how the image fills its box.
			</p>
			<h3>HTML and HTMLSurface</h3>
			<p>
				<span class="inline-code">scene.HTML</span>
				has three modes.
				<span class="inline-code">HTMLDOM</span>
				projects real document nodes over the canvas.
				<span class="inline-code">HTMLPortal</span>
				moves an existing element into the projection.
				<span class="inline-code">HTMLTexture</span>
				asks for a rasterized surface inside the 3D scene.
			</p>
			<p>
				Be honest about texture mode.
				<span class="inline-code">scene.HTMLSurface</span>
				lowers to an explicit DOM overlay fallback today. It records the mode and the fallback reason in the IR, so tooling can see the degradation. The native texture manager does not exist yet.
			</p>
			<p>
				<span class="inline-code">MaxTexturePixels</span>
				caps each surface. The default is 1024 by 1024, which keeps one RGBA8 surface near 4 MB. Presets run
				<span class="inline-code">HTMLTextureMaxPixels512</span>
				,
				<span class="inline-code">1024</span>
				, and
				<span class="inline-code">2048</span>
				, with
				<span class="inline-code">HTMLTextureMaxPixelsUnbounded</span>
				to opt out.
			</p>
			{CodeBlock("go", data.sample035)}
		</section>
		<section id="transmission">
			<h2>Volume transmission</h2>
			<p>
				Set StandardMaterial.Transmission above zero to refract the opaque scene, including the ocean, on WebGPU and WebGL2. Glass draws after the opaque scene even when Opacity is one. Roughness selects the blur level of a separate mipmapped scene texture.
			</p>
			<p>
				Thickness is the ray length in world units; zero gives a thin sheet. IOR controls Snell refraction and Fresnel reflection (default 1.5). AttenuationColor is a linear RGB triple that gives transmittance at AttenuationDistance. A zero distance disables absorption; positive distances apply Beer–Lambert attenuation. HDR environment radiance retains the PBR Fresnel reflection.
			</p>
			<p>
				Full quality builds up to nine mip levels; balanced builds up to five. Constrained quality uses environment transmission and allocates no scene capture. Quality ladders use the environment approximation at rung zero, balanced capture at rung one, and full capture above it. Inspect data-gosx-scene3d-transmission for the active path.
			</p>
			<p>
				The screen-space ray projects the exit point of the authored thickness. Off-screen rays fade to the environment. Transparent layers are excluded from the captured background, and the renderer does not trace hidden geometry or solve multiple internal bounces. WebGL2 uses a bounded RGBA8 fallback when HDR color targets are unavailable.
			</p>
		</section>
		<section id="gltf">
			<h2>glTF Loading</h2>
			<p>
				<span class="inline-code">scene.Model</span>
				instances a glTF 2.0 asset. The loader reads binary glTF and JSON glTF (preserving indexed geometry as <span class="inline-code">Uint16Array</span>/<span class="inline-code">Uint32Array</span>), embedded textures, <span class="inline-code">COLOR_0</span> vertex colors, <span class="inline-code">TEXCOORD_1</span>, <span class="inline-code">KHR_mesh_quantization</span>, and <span class="inline-code">EXT_mesh_gpu_instancing</span>. Decoding runs off the main thread in a Blob Web Worker with Transferable <span class="inline-code">ArrayBuffer</span>s and automatic inline fallback when <span class="inline-code">Worker</span> is unavailable.
				<span class="inline-code">Fit</span>,
				<span class="inline-code">FitAlign</span>, and
				<span class="inline-code">Bounds</span>
				normalize an asset into a target box, which saves guessing the author's unit scale.
			</p>
			{CodeBlock("go", data.sample036)}
			<h3>Material and scene extensions</h3>
			<ul>
				<li>
					<span class="inline-code">KHR_materials_clearcoat</span>
					— clearcoat factor, <span class="inline-code">ClearcoatRoughness</span>, <span class="inline-code">ClearcoatRoughnessMap</span>, and <span class="inline-code">ClearcoatNormalMap</span>.
				</li>
				<li>
					<span class="inline-code">KHR_materials_transmission</span> &amp; <span class="inline-code">KHR_materials_volume</span>
					— transmission factor + <span class="inline-code">TransmissionMap</span>, scalar thickness + <span class="inline-code">ThicknessMap</span>, <span class="inline-code">AttenuationDistance</span>, and <span class="inline-code">AttenuationColor</span>.
				</li>
				<li>
					<span class="inline-code">KHR_materials_dispersion</span>
					— maps to <span class="inline-code">Dispersion</span>.
				</li>
				<li>
					<span class="inline-code">KHR_materials_iridescence</span>
					— iridescence factor, <span class="inline-code">IridescenceIOR</span>, <span class="inline-code">IridescenceThicknessMin</span>/<span class="inline-code">Max</span>, and <span class="inline-code">IridescenceThicknessMap</span>.
				</li>
				<li>
					<span class="inline-code">KHR_materials_sheen</span>
					— peak scalar <span class="inline-code">Sheen</span> plus <span class="inline-code">SheenColor</span>, <span class="inline-code">SheenRoughness</span>, <span class="inline-code">SheenColorMap</span>, and <span class="inline-code">SheenRoughnessMap</span>.
				</li>
				<li>
					<span class="inline-code">KHR_materials_anisotropy</span>
					— projected signed <span class="inline-code">Anisotropy</span> plus <span class="inline-code">AnisotropyRotation</span> and <span class="inline-code">AnisotropyMap</span>.
				</li>
				<li>
					<span class="inline-code">KHR_materials_specular</span> &amp; <span class="inline-code">KHR_materials_ior</span>
					— maps to <span class="inline-code">SpecularIntensity</span>, <span class="inline-code">SpecularColor</span>, and <span class="inline-code">IOR</span>.
				</li>
				<li>
					<span class="inline-code">KHR_materials_emissive_strength</span>
					— maps to <span class="inline-code">Emissive</span> and linear <span class="inline-code">EmissiveColor</span>.
				</li>
				<li>
					<span class="inline-code">KHR_materials_unlit</span>
					— switches to the flat shading path. Both GPU backends read it.
				</li>
				<li>
					<span class="inline-code">KHR_texture_transform</span>
					— builds per-map 2×3 UV matrices (honouring extension <span class="inline-code">texCoord</span> overrides).
				</li>
				<li>
					<span class="inline-code">EXT_mesh_gpu_instancing</span> &amp; <span class="inline-code">KHR_lights_punctual</span>
					— builds direct GPU instanced batches and parses punctual light nodes.
				</li>
			</ul>
			<p>
				A required extension outside that list produces one console warning naming it, because a dropped required extension changes how the asset looks.
			</p>
			<h3>Geometry and texture compression</h3>
			<div class="scene3d-warning" role="note">
				<p class="scene3d-warning__title">
					<span class="inline-code">EXT_meshopt_compression</span> is supported; Draco and inline glTF BasisU are not.
				</p>
				<p>
					Assets compressed with <span class="inline-code">EXT_meshopt_compression</span> (including triangle <span class="inline-code">INDICES</span>, <span class="inline-code">QUATERNION</span> filters, and meshopt v1 headers) decode in the worker/runtime decoder. Assets using <span class="inline-code">KHR_draco_mesh_compression</span> still raise a named error, and glTF textures using <span class="inline-code">KHR_texture_basisu</span> warn and render without that map.
				</p>
				<p>
					For compressed block textures and progressive mip delivery, export textures through the GoSX asset pipeline (<span class="inline-code">GoSXMipChain</span> BC7 mip streaming / KTX2 / ETC2 / ASTC) rather than embedding BasisU inside glTF.
				</p>
			</div>
			<p>
				One more asymmetry worth knowing: the Go side never loads a glTF file. Ray queries against a
				<span class="inline-code">Model</span>
				therefore use a bounds box, not triangles. See
				<a href="#raycasting">Raycasting and Picking</a>
				.
			</p>
		</section>
		<section id="compression">
			<h2>Compression and Progressive Transport</h2>
			<p>
				<span class="inline-code">Props.Compression</span>
				quantizes bulk float arrays in the IR: point positions and sizes, instanced transforms, and animation keyframe times and values.
			</p>
			<p>
				The codec is per-chunk minimum and maximum scalar quantization with bit packing. Chunks hold up to 4096 floats. The only per-chunk metadata is two floats. It is
				<strong>not</strong>
				TurboQuant-backed, and it has no delta stage. Do not expect either.
			</p>
			<p>
				One detail earns its keep. Interleaved data deinterleaves per lane before quantizing, so a 4-by-4 matrix stream splits into 16 lanes and each lane gets its own range. Translation lanes then stop crushing scale lanes, which is exactly what a shared range does to an instanced transform buffer.
			</p>
			{CodeBlock("go", data.sample037)}
			<p>
				Use 12 bits for instanced transforms. That holds the error near 0.069 world units. At 8 bits a transform that spans a wide world range drifts visibly.
			</p>
			{CodeBlock("go", data.sample038)}
		</section>
		<section id="raycasting">
			<h2>Raycasting and Picking</h2>
			<p>
				Scene3D answers ray queries in Go, on the same graph the renderer draws. Use it for hitscan weapons, editor picking, interaction probes, and tests.
			</p>
			<h3>Build an accelerator for many rays</h3>
			<p>
				<span class="inline-code">scene.NewSceneAccelerator</span>
				flattens the graph and builds a bounding-volume hierarchy (BVH). Build it once, then trace per ray. It holds a snapshot, so rebuild it after the graph changes.
			</p>
			<div class="scene3d-stat-row">
				<ui.StatCard Value="58,075 → 1,257 ns" Label="1,000-node graph, per ray" />
				<ui.StatCard Value="107,661 → 560 ns" Label="10,000-instance mesh, per ray" />
				<ui.StatCard Value="1 alloc" Label="per ray, either path" />
			</div>
			{CodeBlock("go", data.sample039)}
			<p>
				Three one-shot helpers skip the accelerator for a single query:
				<span class="inline-code">scene.Raycast</span>
				,
				<span class="inline-code">scene.RaycastGraph</span>
				, and
				<span class="inline-code">scene.RaycastAll</span>
				. An instanced mesh reports one hit per intersected instance, identified by
				<span class="inline-code">InstanceIndex</span>
				.
			</p>
			<p>
				Pass
				<span class="inline-code">scene.AtTime(seconds)</span>
				when groups, meshes or sprites spin or float. A one-shot query without it picks the scene as it is at time 0.
			</p>
			<h3>Every hit names its method</h3>
			<p>
				<span class="inline-code">RayHit.Method</span>
				records the routine that produced the answer, so a trace never overstates its exactness.
			</p>
			<div class="scene3d-table-wrap" tabindex="0">
				<table class="scene3d-matrix">
					<caption>Intersection method per geometry.</caption>
					<thead>
						<tr>
							<th scope="col">Geometry</th>
							<th scope="col">Method</th>
							<th scope="col">Exactness</th>
						</tr>
					</thead>
					<tbody>
						<tr>
							<th scope="row">SphereGeometry</th>
							<td>analytic-sphere</td>
							<td>exact</td>
						</tr>
						<tr>
							<th scope="row">CubeGeometry, BoxGeometry</th>
							<td>analytic-aabb</td>
							<td>exact</td>
						</tr>
						<tr>
							<th scope="row">PlaneGeometry</th>
							<td>analytic-plane</td>
							<td>exact</td>
						</tr>
						<tr>
							<th scope="row">PyramidGeometry</th>
							<td>analytic-pyramid</td>
							<td>exact</td>
						</tr>
						<tr>
							<th scope="row">CylinderGeometry (cone included)</th>
							<td>analytic-frustum</td>
							<td>exact</td>
						</tr>
						<tr>
							<th scope="row">TorusGeometry</th>
							<td>analytic-torus</td>
							<td>exact</td>
						</tr>
						<tr>
							<th scope="row">BufferGeometry, PolygonGeometry</th>
							<td>mesh-triangle</td>
							<td>exact triangles</td>
						</tr>
						<tr>
							<th scope="row">TorusKnotGeometry</th>
							<td>tessellated-triangle</td>
							<td>exact on the tessellation</td>
						</tr>
						<tr>
							<th scope="row">LinesGeometry</th>
							<td>line-threshold</td>
							<td>pick radius</td>
						</tr>
						<tr>
							<th scope="row">Points, Sprite</th>
							<td>point-threshold</td>
							<td>pick radius</td>
						</tr>
						<tr>
							<th scope="row">Decal</th>
							<td>analytic-plane</td>
							<td>exact</td>
						</tr>
						<tr>
							<th scope="row">Model (glTF)</th>
							<td>bounds-aabb</td>
							<td>bounds only</td>
						</tr>
					</tbody>
				</table>
			</div>
			<p>
				Points, sprites, and line strokes own no world thickness, so a ray hits one when it passes within a radius.
				<span class="inline-code">scene.PointThreshold</span>
				sets that radius; the default is 0.1 world units. This mirrors the two separate three.js thresholds for points and lines, kept as one number.
			</p>
			<p>
				A
				<span class="inline-code">Model</span>
				hits a bounds box because Go never loads the glTF file. If you need triangles, tessellate the mesh yourself and ship a
				<span class="inline-code">BufferGeometry</span>
				.
			</p>
			<h3>Read the trace</h3>
			<p>
				<span class="inline-code">Trace</span>
				returns traversal telemetry with no wall-clock timings, so a snapshot stays stable across machines.
			</p>
			{CodeBlock("go", data.sample040)}
			<h3>Browser picking</h3>
			<p>
				GPU picking now works on both GPU backends. Before that, one pickable object forced a whole scene onto WebGL2.
			</p>
			<p>
				The pick contract does not branch on backend. The same input layer produces the pointer events, the pick and drag signal namespaces, and every hit field including the world-space ray.
			</p>
			<p>
				The WebGPU renderer adds a true GPU pick on top of that shared contract. It rasterizes pickable geometry into a 32-bit unsigned integer identifier attachment, then reads back the pointer pixel. It derives every geometric field from the shared CPU helpers WebGL2 uses, so both backends report the same numbers.
			</p>
			<p>
				Opt a mesh out with
				<span class="inline-code">Pickable: scene.Bool(false)</span>
				. Route the results with
				<span class="inline-code">PickSignalNamespace</span>
				,
				<span class="inline-code">DragSignalNamespace</span>
				, and
				<span class="inline-code">EventSignalNamespace</span>
				.
			</p>
		</section>
		<section id="helpers">
			<h2>Helpers and Editor Surfaces</h2>
			<p>
				Six helper nodes lower to line geometry, and one lowers to a gizmo group. Use them for editors, debug views, and documentation figures.
			</p>
			{CodeBlock("go", data.sample041)}
			<p>
				<span class="inline-code">TransformControls</span>
				draws the handles. The browser controls layer owns the pointer mutation. Wire it live with two signals.
			</p>
			<ul>
				<li>
					<span class="inline-code">GizmoInputSignal</span>
					— switches the active mode with no re-render.
				</li>
				<li>
					<span class="inline-code">GizmoOutputSignal</span>
					— publishes each drag phase: target, mode, axis, phase, and the resulting transform.
				</li>
			</ul>
			<p>
				Three mesh flags cooperate with the gizmo.
				<span class="inline-code">GizmoHelper</span>
				marks a mesh as part of the live helper group.
				<span class="inline-code">GizmoFormMode</span>
				labels which form it belongs to.
				<span class="inline-code">GizmoRing</span>
				keeps the older mode-only toggle for a rotate ring.
			</p>
			<p>
				<span class="inline-code">Props.Inspector</span>
				enables the built-in scene inspector overlay.
				<span class="inline-code">gosx dev --scene-inspector</span>
				turns it on for a whole development run.
				<span class="inline-code">Props.Stats</span>
				shows the frame statistics overlay.
			</p>
		</section>
		<section id="physics-audio">
			<h2>Physics and Audio</h2>
			<h3>Physics</h3>
			<p>
				<span class="inline-code">Props.Physics</span>
				declares a scene-wide rigid-body world. A zero value means physics is off. Attach a body to a mesh with
				<span class="inline-code">Mesh.RigidBody</span>
				; the mesh identifier becomes the body identifier, and the physics runner then drives that mesh's transform.
			</p>
			<p>
				The IR carries the config beside the declared bodies. A server can therefore rebuild an authoritative world from the IR, then run it behind a simulation runner and a hub.
			</p>
			{CodeBlock("go", data.sample042)}
			<p>
				Collider shapes are
				<span class="inline-code">box</span>
				,
				<span class="inline-code">sphere</span>
				,
				<span class="inline-code">capsule</span>
				, and
				<span class="inline-code">plane</span>
				. Convex hulls and triangle meshes do not exist yet.
				<span class="inline-code">Constraints</span>
				carries joints; the first supported kind is
				<span class="inline-code">distance</span>
				.
			</p>
			<h3>Audio</h3>
			<p>
				<span class="inline-code">Props.Audio</span>
				declares a sample-player manifest: named buses with volume and mute, plus clips addressed by identifier. The client registers the manifest when the engine mounts. No client change is needed.
			</p>
			{CodeBlock("go", data.sample043)}
			<p>
				One quirk is inherited from the client:
				<span class="inline-code">Muted</span>
				applies only when
				<span class="inline-code">MasterVolume</span>
				is also set. Set both when you need a mute to take effect.
			</p>
		</section>
		<section id="quality">
			<h2>Adaptive Quality and Budgets</h2>
			<p>
				Scene3D caps GPU memory by default. Every cap has a safe zero value and an explicit opt-out.
			</p>
			<ul>
				<li>
					<span class="inline-code">PostFX.MaxPixels</span>
					— 1080p by default.
				</li>
				<li>
					<span class="inline-code">Shadows.MaxPixels</span>
					— 1024 by 1024 by default.
				</li>
				<li>
					<span class="inline-code">HTML.MaxTexturePixels</span>
					— 1024 by 1024 by default.
				</li>
				<li>
					<span class="inline-code">Props.MaxPixels</span>
					and
					<span class="inline-code">MaxDevicePixelRatio</span>
					— cap the main render target at 2,073,600 backing pixels (1080p) by default. Set MaxPixels to scene.MaxPixelsUnbounded to opt out, or supply another positive budget.
				</li>
				<li>
					<span class="inline-code">Props.MSAASamples</span>
					— samples per pixel, with or without post effects. 1 turns multisampling off. WebGPU draws 4 samples for any larger value; WebGL2 uses the value up to the GPU limit.
				</li>
				<li>
					<span class="inline-code">MaxFrameRate</span>
					,
					<span class="inline-code">MaxFPS</span>
					, and
					<span class="inline-code">FrameIntervalMS</span>
					— override the default 60 fps ambient loop cap. Input and transitions follow the display by default; set MaxFrameRate above 60 to raise the ambient cap.
				</li>
				<li>
					<span class="inline-code">Props.FramePacing</span>
					— set to
					<span class="inline-code">"vsync-divisor"</span>
					to pace evenly across refresh rates. The client renders on every k-th display tick, instead of skipping ticks by a fixed millisecond interval. It picks the smallest k (1 to 4) that covers the recent render cost, so a scene at
					<span class="inline-code">MaxFrameRate</span>
					50 on a 100 Hz display gets an exact 50 fps instead of an uneven 40 to 48 fps. A lower authored cap still raises k past 4, so the paced rate never exceeds it.
				</li>
			</ul>
			<h3>Frame-time governor</h3>
			<p>
				AdaptiveQuality is on by default. The tier governor may reduce effects and resolution under load, then recover after sustained clean frame cadence. Set AdaptiveQuality to scene.Bool(false) to keep quality fixed. The full tier starts at the capability DPR cap; the main-canvas pixel budget still applies.
			</p>
			<p>
				The adaptive block reacts to delivered frame time.
			</p>
			{CodeBlock("go", data.sample044)}
			<h3>Quality ladder</h3>
			<p>
				<span class="inline-code">Props.QualityLadder</span>
				replaces the legacy pixel-ratio tiers with a work-based ladder. One design law shapes the schema: degradation reduces
				<em>work</em>
				, never
				<em>clarity</em>
				. A rung has no resolution field, no pixel-ratio field, and no post-effect pixel budget. You physically cannot author a blur.
			</p>
			{CodeBlock("go", data.sample045)}
			<p>
				<span class="inline-code">ComputeBudgetScale</span>
				scales particle counts, and a compute graph can read it as a parameter named computeBudgetScale.
				<span class="inline-code">ExpensivePassCadence</span>
				redraws shadow maps (and, on WebGPU, the normal prepass) every Nth frame, at least every 8th, and a still scene draws on until a skipped map is redrawn. Use scene.Zero to ask a budget for nothing; a plain 0 keeps the full budget.
			</p>
		</section>
		<section id="streaming">
			<h2>Streaming Scene Mutations</h2>
			<p>
				<span class="inline-code">scene.DiffCommands</span>
				compares two scene states and emits the minimum command list that turns the first into the second. Send the list over a hub and the client applies it without a re-render.
			</p>
			{CodeBlock("go", data.sample046)}
			<p>
				Command builders exist for each record kind. Use one to emit a targeted patch with no diff.
			</p>
			<ul>
				<li>
					<span class="inline-code">CreateObjectCommand</span>
					and
					<span class="inline-code">RemoveObjectCommand</span>
					for one mesh.
				</li>
				<li>
					<span class="inline-code">SetCameraCommand</span>
					and
					<span class="inline-code">SetEnvironmentCommand</span>
					for scene-wide state.
				</li>
				<li>
					<span class="inline-code">SetMaterialsCommand</span>
					,
					<span class="inline-code">SetPostEffectsCommand</span>
					, and
					<span class="inline-code">SetPostUniformsCommand</span>
					for appearance.
				</li>
				<li>
					One builder per particle, instance, model, light, label, sprite, HTML, and animation collection.
				</li>
			</ul>
			<p>
				<span class="inline-code">SetPostUniformsCommand</span>
				is the non-destructive path: it patches effect uniforms without rebuilding the chain.
			</p>
			<p>
				<span class="inline-code">SetPostEffectParamsCommand</span>
				does the same for a built-in effect's numbers: depth of field's focus distance, aperture, and maximum blur, and the tone mapper's exposure. It fails by name for a parameter that would change shader text. <span class="inline-code">PatchModelsCommand</span> updates a mounted model's <span class="inline-code">MorphWeights</span>, <span class="inline-code">JointScales</span>, <span class="inline-code">Attachments</span>, <span class="inline-code">Scale</span>, <span class="inline-code">Visible</span>, and Selena <span class="inline-code">Uniforms</span> on the next frame without reloading.
			</p>
			<h3>Zero-copy binary CommandRing and worker offload</h3>
			<p>
				For high-rate frame loops driven by Web Workers or WASM engines, <span class="inline-code">engine.Ring</span> and <span class="inline-code">scene.CommandRing</span> encode 80-byte (20-word) fixed-stride binary records (<span class="inline-code">CommandRingOpTransform</span>, <span class="inline-code">CommandRingOpVisibility</span>, and <span class="inline-code">CommandRingOpScalar</span> up to 16 floats) with zero per-frame allocations. The engine worker reads the ring directly over <span class="inline-code">SharedArrayBuffer</span>, transferred <span class="inline-code">ArrayBuffer</span>s, or WASM linear memory and dispatches directly into Scene3D.
			</p>
		</section>
		<section id="native-preview">
			<h2>Native Preview and Certification</h2>
			<p>
				Two packages render and certify a scene with no browser, no WebGPU device, and no platform graphics driver.
			</p>
			<h3>scene/preview</h3>
			<p>
				<span class="inline-code">preview.Render</span>
				lowers typed props to the native render bundle and rasterizes one frame in pure Go. Use it for authoring previews, thumbnails, documentation images, and deterministic visual tests. It also accepts a bare IR or the serialized props JSON, which lets a command-line tool render an artifact it received rather than built.
			</p>
			{CodeBlock("go", data.sample047)}
			<h3>scene/harness</h3>
			<p>
				<span class="inline-code">harness.New</span>
				starts a browser-free session. Interleave frames and ray probes to model a camera move and a pointer hover, then write one JSON report designed for both humans and agents.
			</p>
			<p>
				The report carries the evidence a golden-hash test needs:
			</p>
			<ul>
				<li>a SHA-256 hash of each frame;</li>
				<li>
					pixel coverage, changed-pixel counts, and visible bounds;
				</li>
				<li>
					unique colour counts, luminance variance, and edge energy;
				</li>
				<li>
					draw batch, instance, and material counts;
				</li>
				<li>
					Selena artifact hashes and validation state per material.
				</li>
			</ul>
			{CodeBlock("go", data.sample048)}
			<p>
				The session builds one accelerator for the graph and reuses it for every trace, so a long probe sequence stays cheap.
			</p>
		</section>
		<section id="assets">
			<h2>Asset Planning</h2>
			<div class="scene3d-warning" role="note">
				<p class="scene3d-warning__title">
					<span class="inline-code">gosx assets plan</span>
					inventories and plans. It does not execute.
				</p>
				<p>
					Every meshopt pass, Draco pass, KTX2 transcode, image-based-lighting prefilter, split-sum lookup table, and level-of-detail stack entry is reported as a
					<span class="inline-code">candidate</span>
					or
					<span class="inline-code">planned</span>
					action. No encoder exists in the module. The command tells you what work exists. You still have to do it.
				</p>
			</div>
			{CodeBlock("bash", data.sample049)}
			<p>
				The report is still useful. It classifies every asset, probes glTF and KTX2 containers, and measures HTML texture budgets. It also lists shader entry points and names the diagnostics that would break a build. Read it as a work list, not a receipt.
			</p>
			<p>
				Asset manifests stay simple until you opt into variants. Register a base binary glTF or texture for every browser. Add capability-gated variants for compressed or high-end forms. Collapse them with
				<span class="inline-code">
					rt.Assets().ManifestFor("webgpu", "ktx2")
				</span>
				once the route knows its target tier.
			</p>
		</section>
		<section id="full-stack-3d">
			<h2>Full-Stack 3D</h2>
			<p>
				Scene3D is part of the GoSX page model. One route can do four things at once from the same loader contract:
			</p>
			<ul>
				<li>server-render the page shell;</li>
				<li>stream data through a hub;</li>
				<li>hydrate island controls;</li>
				<li>mount the 3D surface.</li>
			</ul>
			<p>
				Compute islands fill the headless controller role. They hydrate through the island virtual machine and the shared-signal bridge, and they own no document nodes. That makes them the right place for input normalization and scene state derivation.
			</p>
			{CodeBlock("go", data.sample050)}
			<p>
				Use
				<span class="inline-code">game.Web3DProfile()</span>
				for configurators, maps, and simulation dashboards. Use
				<span class="inline-code">game.FightingProfile()</span>
				or a custom profile when the page is a deterministic game surface.
			</p>
		</section>
		<section id="node-index">
			<h2>Node Type Index</h2>
			<p>
				Thirty types satisfy
				<span class="inline-code">scene.Node</span>
				. Every one may appear in
				<span class="inline-code">scene.NewGraph</span>
				.
			</p>
			<h3>Structure and geometry</h3>
			<div class="scene3d-geometry-grid">
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">Group</span>
					<span class="scene3d-geometry-fields">position, rotation, inherited affine scale</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">Mesh</span>
					<span class="scene3d-geometry-fields">geometry, material, leaf scale</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">LODGroup</span>
					<span class="scene3d-geometry-fields">distance-swapped levels</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">Decal</span>
					<span class="scene3d-geometry-fields">projected planar marker</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">Model</span>
					<span class="scene3d-geometry-fields">glTF instance</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">InstancedMesh</span>
					<span class="scene3d-geometry-fields">N copies, one draw call</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">InstancedGLBMesh</span>
					<span class="scene3d-geometry-fields">N copies of one glTF</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">Scatter</span>
					<span class="scene3d-geometry-fields">seeded procedural instance scatter</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">Text3D</span>
					<span class="scene3d-geometry-fields">world-space extruded/textured 3D text</span>
				</div>
			</div>
			<h3>Particles and simulation</h3>
			<div class="scene3d-geometry-grid">
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">Points</span>
					<span class="scene3d-geometry-fields">supplied point cloud</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">ComputeParticles</span>
					<span class="scene3d-geometry-fields">GPU-simulated, WebGPU only</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">WaterSystem</span>
					<span class="scene3d-geometry-fields">GPU heightfield water</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">Splat</span>
					<span class="scene3d-geometry-fields">3D Gaussian splats (.ply) with optional NeDO soft-body cage (<a href="/docs/guides/splats">guide</a> · <a href="/demos/splat-lab">demo</a>)</span>
				</div>
			</div>
			<h3>Overlays</h3>
			<div class="scene3d-geometry-grid">
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">Label</span>
					<span class="scene3d-geometry-fields">projected text box</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">Sprite</span>
					<span class="scene3d-geometry-fields">projected image billboard</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">HTML</span>
					<span class="scene3d-geometry-fields">dom, portal, or texture mode</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">HTMLSurface</span>
					<span class="scene3d-geometry-fields">texture mode, DOM fallback today</span>
				</div>
			</div>
			<h3>Lights</h3>
			<div class="scene3d-geometry-grid">
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">AmbientLight</span>
					<span class="scene3d-geometry-fields">flat fill</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">DirectionalLight</span>
					<span class="scene3d-geometry-fields">casts shadows</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">PointLight</span>
					<span class="scene3d-geometry-fields">range and decay</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">SpotLight</span>
					<span class="scene3d-geometry-fields">cone and one-map perspective shadows</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">HemisphereLight</span>
					<span class="scene3d-geometry-fields">sky and ground blend</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">RectAreaLight</span>
					<span class="scene3d-geometry-fields">exact diffuse, approximate specular</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">LightProbe</span>
					<span class="scene3d-geometry-fields">folds to ambient</span>
				</div>
			</div>
			<h3>Animation and helpers</h3>
			<div class="scene3d-geometry-grid">
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">AnimationClip</span>
					<span class="scene3d-geometry-fields">keyframe channels</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">AxesHelper</span>
					<span class="scene3d-geometry-fields">coloured XYZ axes</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">GridHelper</span>
					<span class="scene3d-geometry-fields">XZ reference grid</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">BoxHelper</span>
					<span class="scene3d-geometry-fields">wire box from extents</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">BoundingBoxHelper</span>
					<span class="scene3d-geometry-fields">wire box from min and max</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">SkeletonHelper</span>
					<span class="scene3d-geometry-fields">bone graph as lines</span>
				</div>
				<div class="scene3d-geometry-card glass-panel">
					<span class="scene3d-geometry-name">TransformControls</span>
					<span class="scene3d-geometry-fields">translate, rotate, scale handles</span>
				</div>
			</div>
		</section>
	</div>
}
