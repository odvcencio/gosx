package eulerian

func Page() Node {
	return <section class="eulerian" aria-labelledby="eulerian-title">
		<header class="eulerian-head">
			<div>
				<h1 id="eulerian-title">Eulerian Fluid</h1>
				<p>Dye rises from the inlet and curls around the brass baffle.</p>
			</div>
			<a href="/demos/fluid">Velocity field demo</a>
		</header>
		<div class="eulerian-stage">
			<Scene3D id="eulerian-plume" {...data.scene} />
		</div>
		<footer class="eulerian-footer">
			<p>Drag to orbit. Scroll or pinch to zoom.</p>
			<dl>
				<div><dt>Grid</dt><dd>22 × 20 × 16</dd></div>
				<div><dt>Flow</dt><dd>Incompressible</dd></div>
				<div><dt>Pressure</dt><dd>Eos-calibrated projection</dd></div>
			</dl>
		</footer>
		<script src={data.pointStream} defer></script>
	</section>
}
