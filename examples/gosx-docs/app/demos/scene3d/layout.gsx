package docs

func Layout() Node {
	return <section class="geometry-zoo" data-study={data.active} aria-labelledby="geometry-zoo-title" data-gosx-scene3d-status-scope>
		<header class="geometry-zoo__head">
			<div class="geometry-zoo__heading">
				<h1 id="geometry-zoo-title">Geometry Zoo</h1>
				<p>Explore how materials reflect light, bend, and recover.</p>
			</div>
			<nav class="geometry-zoo__studies" aria-label="Material studies">
				<Each of={data.studies} as="study">
					<a href={study.Href} data-gosx-native="true" data-specimen={study.Slug} aria-current={study.Active ? "page" : nil}>{study.Label}</a>
				</Each>
			</nav>
		</header>

		<figure class="geometry-zoo__instrument">
			<div class="geometry-zoo__stage gosx-scene3d-poster-stage" data-gosx-scene3d-poster-stage>
				<img class="gosx-scene3d-poster" src={data.poster} width={data.posterWidth} height={data.posterHeight} alt="" decoding="async" fetchpriority="high" />
				<Scene3D id="geometry-zoo-scene" {...data.scene} stats={false} class="geometry-zoo__canvas" />
			</div>
			<Slot />
		</figure>

		<footer class="geometry-zoo__foot">
			<p>Drag to orbit. Scroll or pinch to zoom.</p>
			<div class="geometry-zoo__resources">
				<a href="/docs/scene3d/" data-gosx-link="true">Scene3D guide</a>
				<If cond={data.deformable}>
					<a href={data.modelURL} download>Download EOS model</a>
				</If>
			</div>
		</footer>
		<p class="visually-hidden" role="status" aria-live="polite">
			GoSX renderer
			<output class="visually-hidden" data-gosx-scene3d-status="renderer">starting…</output>
			<output data-gosx-scene3d-status="fallback" hidden></output>
		</p>
	</section>
}
