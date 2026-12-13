package deformable

func Page() Node {
	return <section
		class="deformable-demo"
		data-gosx-scene3d-control-scope
		data-deformable-model={data.model}
		data-deformable-preset={data.preset}
		aria-labelledby="deformable-title"
	>
		<header class="deformable-head">
			<div class="deformable-titleblock">
				<h1 id="deformable-title">Scene3D Deformables</h1>
				<p class="deformable-credit">NeDO × Eos · live cloth, skin &amp; soft impressions</p>
			</div>
			<a href="/demos">All demos</a>
		</header>
		<div class="deformable-preview" role="status">
			<img
				src="/demos/posters/deformable.webp"
				alt="A frame from Hero Cloth showing a sheet draped over a moving sphere and a brass arm."
				width="960"
				height="600"
				loading="lazy"
			 />
			<div>
				<h2>Hero Cloth preview</h2>
				<p>Live deformable simulation requires WebGPU. This browser can’t start it here.</p>
				<a href="/demos/eulerian" data-gosx-native="true">Try the live smoke simulation →</a>
				<a href="/docs/scene3d" data-gosx-link="true">Read the Scene3D guide →</a>
			</div>
		</div>
		<nav class="deformable-nav deformable-presets" aria-label="Scenes">
			<Each of={data.presets} as="choice">
				<a data-gosx-native="true" href={choice.Href} aria-current={choice.Current ? "true" : nil}>{choice.Label}</a>
			</Each>
		</nav>
		<div class="deformable-workspace">
			<div class="deformable-stage">
				<div class="deformable-viewport">
					<Scene3D id="eos-deformable-scene" {...data.scene} />
					<p class="deformable-optimizer-status" role="status"><span class="deformable-optimizer-loading">Loading NeDO…</span><span class="deformable-optimizer-fallback">Using the fallback solver.</span></p>
					<p class="deformable-loading" role="status">Preparing the WebGPU simulation…</p>
				</div>
				<div class="demo-orbit" role="group" aria-label="Scene controls">
					<a href={data.replay} data-gosx-native="true">Replay</a>
					<button type="button" data-gosx-scene3d-orbit="left" aria-label="Orbit left">←</button>
					<button type="button" data-gosx-scene3d-orbit="right" aria-label="Orbit right">→</button>
					<button type="button" data-gosx-scene3d-orbit="zoom-out" aria-label="Zoom out">−</button>
					<button type="button" data-gosx-scene3d-orbit="zoom-in" aria-label="Zoom in">+</button>
					<button type="button" data-gosx-scene3d-orbit="reset">Reset view</button>
				</div>
				<p class="deformable-hint">Drag to orbit. Scroll to zoom.</p>
			</div>
			<aside class="deformable-controls" aria-label="Simulation controls">
				<h2>{data.title}</h2>
				<p>{data.summary}</p>
				<p class="deformable-note">A setting restarts the simulation.</p>
				<h3>Surface</h3>
				<nav class="deformable-nav deformable-surfaces deformable-swatches" aria-label="Surface">
					<Each of={data.surfaces} as="choice">
						<a
							data-gosx-native="true"
							data-swatch={choice.Slug}
							href={choice.Href}
							aria-current={choice.Current ? "true" : nil}
						>{choice.Label}</a>
					</Each>
				</nav>
				<h3>Lighting</h3>
				<nav class="deformable-nav deformable-lights deformable-swatches" aria-label="Lighting">
					<Each of={data.lights} as="choice">
						<a
							data-gosx-native="true"
							data-swatch={choice.Slug}
							href={choice.Href}
							aria-current={choice.Current ? "true" : nil}
						>{choice.Label}</a>
					</Each>
				</nav>
				<details class="deformable-solver">
					<summary>{data.solverSummary}</summary>
					<p>Each iteration refines the result within a simulation substep. More iterations take more GPU time.</p>
					<h3>Eos checkpoint</h3>
					<nav class="deformable-nav" aria-label="Eos checkpoint">
						<Each of={data.models} as="choice">
							<a data-gosx-native="true" href={choice.Href} aria-current={choice.Current ? "true" : nil}>{choice.Label}</a>
						</Each>
					</nav>
					<h3>Solver iterations</h3>
					<nav class="deformable-nav deformable-budgets" aria-label="Solver iterations">
						<Each of={data.budgets} as="choice">
							<a data-gosx-native="true" href={choice.Href} aria-current={choice.Current ? "true" : nil}>{choice.Label}</a>
						</Each>
					</nav>
					<a href="https://zhoujingyu.com/nedo.pdf">Read the NeDO paper</a>
				</details>
			</aside>
		</div>
	</section>
}
