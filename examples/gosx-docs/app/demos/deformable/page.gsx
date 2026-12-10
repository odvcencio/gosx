package deformable

func Page() Node {
	return <section class="deformable-demo" data-deformable-model={data.model} aria-labelledby="deformable-title">
		<header class="deformable-head">
			<div>
				<h1 id="deformable-title">Scene3D Deformables</h1>
				<p>Cloth, gel, and shells under load.</p>
			</div>
			<a href="/demos">All demos</a>
		</header>
		<nav class="deformable-nav" aria-label="Scenes">
			<Each of={data.presets} as="choice">
				<a href={choice.Href} aria-current={choice.Current ? "true" : nil}>{choice.Label}</a>
			</Each>
		</nav>
		<div class="deformable-workspace">
			<div class="deformable-viewport">
				<Scene3D id="eos-deformable-scene" {...data.scene} />
			</div>
			<aside class="deformable-controls" aria-label="Simulation controls">
				<h2>{data.title}</h2>
				<p>{data.summary}</p>
				<h3>Eos checkpoint</h3>
				<nav class="deformable-nav" aria-label="Eos checkpoint">
					<Each of={data.models} as="choice">
						<a href={choice.Href} aria-current={choice.Current ? "true" : nil}>{choice.Label}</a>
					</Each>
				</nav>
				<h3>Solver iterations</h3>
				<nav class="deformable-nav" aria-label="Solver iterations">
					<Each of={data.budgets} as="choice">
						<a href={choice.Href} aria-current={choice.Current ? "true" : nil}>{choice.Label}</a>
					</Each>
				</nav>
				<p>Drag to orbit. Scroll to zoom.</p>
				<a href="https://zhoujingyu.com/nedo.pdf">Read the NeDO paper</a>
			</aside>
		</div>
	</section>
}
