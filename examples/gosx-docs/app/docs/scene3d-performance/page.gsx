package docs

func Page() Node {
	return <div>
		<section id="find-bottleneck">
			<h2>Find the bottleneck</h2>
			<p>
				Run <a href="/demos/beacon">Blackglass Coast</a> before a change, note the timings, make one change, then run it again and compare. See <a href="/docs/scene3d">Scene3D</a> and <a href="/docs/debugging-scene3d">Debugging Scene3D</a>.
			</p>
			<ul>
				<li><strong>Split CPU work.</strong> Time command application and render bundle construction apart from renderer submission. Then compare submission time with GPU time.</li>
				<li><strong>Read the callback correctly.</strong> <span class="inline-code">requestAnimationFrame</span> intervals show callback cadence only. They cannot measure actual displayed FPS.</li>
				<li><strong>Patch transforms only.</strong> Use <span class="inline-code">scene.DiffScene</span> with <span class="inline-code">DiffOptions.PatchTransforms</span> for pure transform changes.</li>
				<li><strong>Handle color directly.</strong> Material updates may emit remove and create work. For a color change, send a direct <span class="inline-code">scene.CommandSetMaterial</span> command and set its color field.</li>
			</ul>
		</section>
		<section id="preloads">
			<h2>Scene-driven preloads and mip streaming</h2>
			<p>
				Scene3D starts downloading its first resources while the browser parses the page. You do not need app JavaScript or hand-written preload links.
			</p>
			<p>
				The server reads each engine's scene data and emits script preloads for the WebGPU and WebGL2 backend candidates. A forced WebGL scene preloads WebGL2. A scene whose backend verdict allows only WebGPU preloads WebGPU. When both backends are candidates, neither is preloaded: the browser chooses its backend at runtime and downloads only that renderer, so a WebGPU page does not pay for the WebGL2 renderer.
			</p>
			<p>
				Scenes with models preload the glTF chunk, which also handles <span class="inline-code">EXT_meshopt_compression</span> and off-main-thread Blob Web Worker decoding with Transferable <span class="inline-code">ArrayBuffer</span>s and automatic inline fallback when <span class="inline-code">Worker</span> is unavailable. Authored animation, compute particles or instanced meshes, and compressed arrays or generated points preload their corresponding chunks. Image-based lighting products and authored KTX2 textures preload the glTF/KTX2 reader, and shared scene programs preload the command chunk. Pages without Scene3D receive no Scene3D preloads.
			</p>
			<p>
				For large BC7 surface textures, <span class="inline-code">GoSXMipChain</span> (<span class="inline-code">assetpipe/texture</span> <span class="inline-code">BuildMipStream</span>, tracked by <span class="inline-code">FeatureMipStreaming</span>) splits a mip chain into a coarse preview KTX2 container and a fine refinement KTX2 container linked by a shared SHA-256 chain hash, so scenes render immediately on coarse mips before streaming high-resolution detail. Asset hints remain bounded (first model per scene, first material per node class, environment lighting, first water system's tile/cubemap images), and progressive models preload only the preview.
			</p>
		</section>
		<section id="rendergraph-aliasing">
			<h2>WebGPU RenderGraph aliasing, GPU culling, and temporal upscaling</h2>
			<p>
				On WebGPU, <span class="inline-code">scene.RenderGraph</span> (<span class="inline-code">CompileRenderGraph</span>) validates pass edges, prunes unreachable passes, orders execution topologically, and aliases non-overlapping transient targets into pooled <span class="inline-code">AliasedSlot</span> GPU textures. Multi-pass pipelines—such as 3D froxel volumetrics (<span class="inline-code">VolumetricFogConfig</span>, <span class="inline-code">BuildVolumetricRenderGraph</span>), <span class="inline-code">GTAO</span>, <span class="inline-code">SSR</span>, and <span class="inline-code">WBOIT</span>—reuse transient VRAM instead of retaining dedicated full-screen buffers per pass.
			</p>
			<ul>
				<li>
					<strong>GPU-driven instancing and Hi-Z occlusion.</strong>
					Set <span class="inline-code">Props.GPUDriven</span> to move opaque <span class="inline-code">InstancedMesh</span> frustum culling and per-shadow-light culling into compute dispatches feeding indirect draws, with optional two-phase hierarchical-Z occlusion (<span class="inline-code">Occlusion: true</span>). Crowd frustum culls submit in their own pre-frame command buffer so frame <span class="inline-code">gpuMS</span> telemetry measures render work cleanly.
				</li>
				<li>
					<strong>Shadow atlas packing.</strong>
					<span class="inline-code">ShadowAtlasAllocator</span> packs power-of-two directional, spot, and point (<span class="inline-code">cube6</span> or <span class="inline-code">paraboloid</span>) shadow tiles into a single quadtree atlas (default 4096×4096, down to 128×128 minimum tiles) instead of binding separate textures per light.
				</li>
				<li>
					<strong>Temporal upscaling and RCAS sharpening.</strong>
					Combine <span class="inline-code">{"TAA{Upscale: true}"}</span> (<span class="inline-code">FeatureTemporalUpscale</span>) with <span class="inline-code">Sharpen</span> (AMD FidelityFX RCAS) and <span class="inline-code">PostFX.MaxPixels</span> to shade internal passes below native 4K while reconstructing crisp edges at canvas resolution.
				</li>
				<li>
					<strong>Idle scene-walk caching.</strong>
					Steady-state frames reuse cached crowd batches, focus proxy lists, and water-manifest scans when nothing read by the walker changed, avoiding redundant main-thread traversals.
				</li>
			</ul>
		</section>
		<section id="webgl-turbo">
			<h2>WebGL2 VAO/UBO turbo and parallel shader compilation</h2>
			<p>
				The WebGL2 backend pairs <span class="inline-code">KHR_parallel_shader_compile</span> with a dedicated VAO/UBO state-reduction layer:
			</p>
			<ul>
				<li>
					<strong>VAO cache:</strong>
					caches up to 1,024 Vertex Array Objects keyed by attribute layout and buffer generation, eliminating redundant <span class="inline-code">vertexAttribPointer</span> and divisor setup across draws.
				</li>
				<li>
					<strong><span class="inline-code">std140</span> Frame and Material UBOs:</strong>
					packs per-frame uniforms (320 bytes at binding 0) and per-material uniforms (192 bytes at binding 1) into uniform buffer objects, cutting per-draw <span class="inline-code">gl.uniform*</span> driver calls.
				</li>
				<li>
					<strong><span class="inline-code">WEBGL_multi_draw</span> batching:</strong>
					batches compatible indexed and instanced meshes through <span class="inline-code">multiDrawElementsWEBGL</span> and <span class="inline-code">multiDrawElementsInstancedWEBGL</span> when the extension is exposed.
				</li>
			</ul>
			<p>
				When WebGL2 exposes <span class="inline-code">KHR_parallel_shader_compile</span>, the runtime submits shader compilation and program linking without blocking on status queries, polls completion across frames, and caches uniform and attribute locations. Use <span class="inline-code">Props.ShaderWarmup</span> alongside build-time Selena artifacts (<span class="inline-code">.sel.json</span>) to pre-warm materials and monitor <span class="inline-code">PendingResources</span> / <span class="inline-code">OnFirstCompleteFrame</span> before revealing a hero scene.
			</p>
		</section>
		<section id="command-ring">
			<h2>Zero-copy binary command ring and worker offload</h2>
			<p>
				For high-frequency entity updates driven by Go/WASM simulations or Web Workers, <span class="inline-code">engine.Ring</span> and <span class="inline-code">scene.CommandRing</span> replace per-frame JSON diffs with a 64-byte header and fixed 80-byte (20-word) records:
			</p>
			<ul>
				<li>
					<span class="inline-code">CommandRingOpTransform</span> (mat4, TRS, or mat3 payloads per <span class="inline-code">EntityID</span>);
				</li>
				<li>
					<span class="inline-code">CommandRingOpVisibility</span> (visibility bit and layer mask);
				</li>
				<li>
					<span class="inline-code">CommandRingOpScalar</span> (up to 16 <span class="inline-code">float32</span> material or scalar slots).
				</li>
			</ul>
			<p>
				The engine worker runtime reads the ring zero-copy over <span class="inline-code">SharedArrayBuffer</span>, transferred <span class="inline-code">ArrayBuffer</span>s, or WASM linear memory and dispatches directly to Scene3D's command-ring applier, keeping allocation and GC pressure near zero during continuous motion.
			</p>
		</section>
		<section id="resolution">
			<h2>Phone canvas resolution, budgets, and frame pacing</h2>
			<p>
				A coarse-pointer display whose short side is at most 600 CSS pixels defaults to a maximum canvas device pixel ratio (DPR) of 1.5. Screen dimensions also cover landscape orientation. CSS size stays the same; the backing canvas uses fewer pixels.
			</p>
			<p>
				Set <span class="inline-code">scene.Props.MaxDevicePixelRatio</span> to override the automatic phone cap (for example, <span class="inline-code">MaxDevicePixelRatio: 2</span> on a capable device). Capability limits, <span class="inline-code">AdaptiveQuality</span>, <span class="inline-code">Props.QualityLadder</span> (which sheds GPU work such as expensive post effects before touching clarity), and <span class="inline-code">MaxPixels</span> (default 1080p: 2,073,600 pixels) still apply.
			</p>
			<p>
				Set <span class="inline-code">Props.FramePacing: "vsync-divisor"</span> to lock rendering to every <em>k</em>-th display tick (1–4, or higher when constrained by <span class="inline-code">MaxFrameRate</span>) rather than jittering across fixed millisecond skips, and set <span class="inline-code">AdaptiveBudget: "gpu"</span> when you want adaptive quality to respond to GPU timing alone.
			</p>
		</section>
		<section id="benchmarking">
			<h2>Benchmark guidance (<span class="inline-code">perf/scene3d_bench</span> and <span class="inline-code">FrameStats</span>)</h2>
			<p>
				Use the canonical benchmark suite in <span class="inline-code">perf/scene3d_bench</span> to evaluate changes across both WebGPU and WebGL2 (and compare against the Three.js reference harness) over five standard workloads (30 warmup frames, 180 measured frames at 1280×720):
			</p>
			<ul>
				<li>
					<span class="inline-code">1k-unique-meshes</span> — 1,000 distinct non-instanced draw calls with varied materials and transforms (exercises VAO/UBO caching, multi-draw, and state sorting).
				</li>
				<li>
					<span class="inline-code">100k-instances</span> — 100,000 instanced meshes with <span class="inline-code">GPUDriven</span> frustum and Hi-Z occlusion culling enabled.
				</li>
				<li>
					<span class="inline-code">500-skinned-rigs</span> — 500 animated skeletal crowd figures testing skinning throughput and pose updates.
				</li>
				<li>
					<span class="inline-code">pbr-postfx-hero</span> — clustered lighting, 3-cascade shadow maps, SSAO/GTAO, mip bloom, ACES tonemapping, and TAA.
				</li>
				<li>
					<span class="inline-code">cold-start-first-frame</span> — bundle parse through first complete rendered frame (<span class="inline-code">ColdStartMS</span>).
				</li>
			</ul>
			<p>
				The synthetic scene contains 45 rigs, 2,000 crowd instances and 120 scenery meshes. Compare <span class="inline-code">control</span> (no commands) with <span class="inline-code">full</span> (eight light changes, one environment update and 120 color patches). Set <span class="inline-code">GPU_CHROME_ENDPOINT</span> to a headed Chrome DevTools endpoint.
			</p>
			<p>
				<span class="inline-code">maxFrameMS=N</span> checks the worst scenario median CPU time across command application, bundle creation and submission. Omit <span class="inline-code">profile</span> for timing runs because profiling overhead distorts the result and it cannot be combined with the budget check.
			</p>
			<pre><code>node scripts/scene3d-environment-swap-bench.mts only=control,full trials=12 present</code></pre>
			<p>
				Measure Blackglass Coast separately on a GPU runner.
			</p>
			<pre><code>GOSX_RENDER_FRAMES=1 go test -tags e2e -count=1 -run '^TestBeaconFrameCost$' -v ./e2e</code></pre>
			<p>
				Set <span class="inline-code">GOSX_BEACON_CPU_P95_MS</span> or <span class="inline-code">GOSX_BEACON_GPU_P95_MS</span> to gate the p95 timings. These variables do not turn on frame sampling by themselves.
			</p>
			<p>
				Track tail latency rather than mean FPS alone: <span class="inline-code">perf/scene3d_bench</span> aggregates <span class="inline-code">FrameMS</span> (min, mean, p50, p95, p99, max), <span class="inline-code">CPUSubmitMS</span>, <span class="inline-code">GPUMS</span>, <span class="inline-code">OnePercentLowFPS</span>, <span class="inline-code">MeanDrawCalls</span>, <span class="inline-code">TotalUploadCalls</span>, <span class="inline-code">TotalUploadedBytes</span>, <span class="inline-code">JSHeapPeakDeltaBytes</span>, and <span class="inline-code">DeviceLost</span>. In production apps, read <span class="inline-code">scene.Surface.FrameStats</span> (or <span class="inline-code">getFrameStats()</span> on the mount handle) for the live 120-frame rolling window of FPS, p50/p95 frame, main-thread, and GPU milliseconds.
			</p>
		</section>
		<section id="measurement">
			<h2>Measure the first frame</h2>
			<p>
				Use a mid-range phone with a cold cache. Record navigation to the first complete 3D frame (<span class="inline-code">FirstCompleteFrameMs</span> / <span class="inline-code">gosx:scene3d:first-complete-frame</span>), the chunk and asset request waterfall, shader compilation main-thread time, and the canvas backing dimensions. Repeat with WebGPU, forced WebGL2 and fallback, and with <span class="inline-code">KHR_parallel_shader_compile</span> unavailable. Check model, water, volumetric, and post-effect scenes for visual parity at the same authored DPR.
			</p>
			<p>
				These mechanisms reduce serial loading, CPU submission, and redundant VRAM allocations. Their effect on first-frame time and Largest Contentful Paint depends on the scene, device, network, and browser; measure both separately.
			</p>
		</section>
	</div>
}
