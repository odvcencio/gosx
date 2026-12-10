package eulerian

func Page() Node {
	return <section class="eulerian" aria-labelledby="eulerian-title">
		<div class="eulerian-copy">
			<header>
				<h1 id="eulerian-title">Smoke around a cylinder</h1>
				<p>A rising plume splits around a fixed cylinder and rolls into vortices in its wake.</p>
			</header>
			<dl class="eulerian-specs">
				<div><dt>Grid</dt><dd>96 × 136 cells</dd></div>
				<div><dt>Pressure</dt><dd>Eos-calibrated projection</dd></div>
			</dl>
			<a href="/demos/fluid">Velocity field demo</a>
		</div>
		<figure class="eulerian-study">
			<div class="eulerian-stage">
				<Scene3D id="eulerian-plume" {...data.scene} />
				<p class="eulerian-connection" role="status">Connecting to live smoke…</p>
			</div>
			<figcaption>
				<span>Smoke density</span>
				<span class="eulerian-legend">Low <i aria-hidden="true"></i> High</span>
			</figcaption>
		</figure>
	</section>
}
