package docs

func Page() Node {
	return <section
		class="scene3d-showcase"
		aria-label="Geometry Zoo interactive material study"
		role="region"
		data-gosx-scene3d-status-scope
	>
		<div class="scene3d-showcase__canvas gosx-scene3d-poster-stage" data-gosx-scene3d-poster-stage>
			<img
				class="gosx-scene3d-poster"
				src="/demos/posters/scene3d.webp"
				alt=""
				width="1000"
				height="625"
				decoding="async"
				fetchpriority="high"
			 />
			<Scene3D {...data.scene} stats={false} />
		</div>
		<div class="scene3d-showcase__overlay">
			<p class="scene3d-showcase__eyebrow">Material study / Scene3D</p>
			<h1 class="scene3d-showcase__title">Geometry Zoo</h1>
			<p class="scene3d-showcase__tagline">
				GoSX v0.61.0 physical PBR lobes under one light rig. Turn the scene to inspect each surface.
			</p>
			<p class="scene3d-showcase__shows">
				What this shows: dispersive crystal refraction, thin-film iridescence, brushed anisotropy, velvet sheen, clearcoat obsidian, and the five-sphere gold roughness ladder under an energy-conserving BRDF.
				<a
					href="https://github.com/odvcencio/gosx/blob/main/docs/scene3d-image-quality.md"
					target="_blank"
					rel="noopener noreferrer"
				>Image quality guide</a>
			</p>
			<p class="scene3d-showcase__controls">
				Drag to orbit · scroll or pinch to zoom
			</p>
			<details class="scene3d-showcase__proof">
				<summary>What GoSX owns</summary>
				<ul>
					<li>
						Typed scene graph, stable mesh IDs, and declarative spin
					</li>
					<li>
						Physical PBR lobes: dispersion, iridescence, anisotropy, sheen, and clearcoat
					</li>
					<li>
						GTAO, cascaded shadow, mip bloom, vignette, color grade, and ACES passes
					</li>
					<li>
						WebGPU and WebGL2 parity with responsive orbit controls
					</li>
				</ul>
				<a
					href="https://github.com/odvcencio/gosx/blob/main/examples/gosx-docs/app/demos/scene3d/program.go"
					target="_blank"
					rel="noopener noreferrer"
				>View the typed scene source</a>
			</details>
		</div>
		<p class="visually-hidden" role="status" aria-live="polite">
			GoSX renderer:
			<output class="visually-hidden" data-gosx-scene3d-status="renderer">starting…</output>
			<output data-gosx-scene3d-status="fallback" hidden></output>
		</p>
	</section>
}
