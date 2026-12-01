package docs

func Page() Node {
	return <section class="orbital-study" aria-labelledby="orbital-study-title">
		<div
			class="orbital-study__scene gosx-scene3d-poster-stage"
			role="group"
			aria-label="Interactive orbital sculpture. Drag to orbit and scroll or pinch to zoom."
			data-gosx-scene3d-poster-stage
		>
			<img
				class="gosx-scene3d-poster"
				src="/demos/posters/showreel.webp"
				alt=""
				width="1000"
				height="625"
				decoding="async"
				fetchpriority="high"
			 />
			<Scene3D {...data.scene} stats={false} />
		</div>
		<div class="orbital-study__intro">
			<p class="orbital-study__eyebrow">A typed Scene3D study</p>
			<h1 id="orbital-study-title">Orbital sculpture</h1>
			<p>
				Turn a sculpture made from twelve typed Go nodes: dispersive glass core, brushed anisotropic rings, iridescent satellites, and a clearcoat obsidian plinth.
			</p>
			<p class="orbital-study__shows">
				What this shows: GoSX v0.61.0 physical PBR lobes within a strict 12-node budget, paired with horizon-based GTAO, temporal anti-aliasing, auto exposure, and two-cascade contact shadows.
				<a
					href="https://github.com/odvcencio/gosx/blob/main/docs/scene3d-image-quality.md"
					target="_blank"
					rel="noopener noreferrer"
				>Image quality guide</a>
			</p>
			<p class="orbital-study__hint">
				Drag to orbit · scroll or pinch to zoom
			</p>
			<a href="/demos" data-gosx-link="true">← All demos</a>
		</div>
	</section>
}
