package splatlab

func Page() Node {
	return <main
		class="splat-lab"
		data-active-splat={data.activeSplatID}
		data-preset={data.preset}
		data-gosx-scene3d-control-scope
	>
		<header class="splat-head">
			<div><p class="splat-eyebrow">SCENE3D · Microcosm · Eos NeDO</p><h1>Gaussian splat lab</h1><p>Bring a point-cloud scene into a live, deformable studio.</p></div>
			<a href="/demos">All demos</a>
		</header>
		<nav class="splat-presets" aria-label="Splat presets">
			<a
				href="/demos/splat-lab?preset=chair"
				data-gosx-native="true"
				data-preset-link="chair"
				aria-current={data.preset == "chair" ? "page" : nil}
			>Chair</a>
			<a
				href="/demos/splat-lab?preset=lego"
				data-gosx-native="true"
				data-preset-link="lego"
				aria-current={data.preset == "lego" ? "page" : nil}
			>Lego</a>
		</nav>
		<div class="splat-workspace">
			<section class="splat-stage" aria-label="Interactive Gaussian splat">
				<div class="splat-viewport"><Scene3D id="splat-lab-scene" {...data.scene} /><p class="splat-loading">Preparing the splat scene…</p><span class="splat-backend" data-splat-status role="status">{data.jobStatus}</span></div>
				<div class="splat-orbit" role="group" aria-label="Scene orbit controls">
					<button type="button" data-gosx-scene3d-orbit="left" aria-label="Orbit left">←</button><button type="button" data-gosx-scene3d-orbit="right" aria-label="Orbit right">→</button><button type="button" data-gosx-scene3d-orbit="zoom-out" aria-label="Zoom out">−</button><button type="button" data-gosx-scene3d-orbit="zoom-in" aria-label="Zoom in">+</button><button type="button" data-gosx-scene3d-orbit="reset">Reset view</button>
				</div>
				<p class="splat-hint">Drag to orbit · scroll to zoom · poke the point cloud</p>
			</section>
			<aside class="splat-controls" aria-label="Splat controls">
				<div class="splat-panel-title"><div><p class="splat-eyebrow">ACTIVE ASSET</p><h2 data-splat-title>{data.title}</h2></div><span class="splat-live">LIVE</span></div>
				<p class="splat-description">A compact real-time tetrahedral cage drives the elastic response.</p>
				<h3>Interaction</h3>
				<div class="splat-actions"><button type="button" data-poke-splat={data.activeSplatID}>Poke splat</button><button type="button" data-bounce-floor="true">Bounce floor</button><button type="button" data-reset-splat={data.activeSplatID}>Reset scene</button></div>
				<label class="splat-slider">Young’s modulus <strong><output data-youngs-readout>12.0 kPa</output></strong><input type="range" min="1000" max="50000" step="500" value={data.youngsModulus} data-youngs-modulus /></label>
				<p class="splat-note">Stiffness controls how strongly the splat resists deformation.</p>
				<h3>Generate a scene</h3>
				<form
					class="splat-generate"
					method="post"
					action="/demos/splat-lab/jobs"
					data-splat-generate
					data-gosx-native="true"
				>
					<label for="splat-prompt">Describe a new splat</label><textarea id="splat-prompt" name="prompt" rows="3" required>A colorful Lego construction built from toy bricks</textarea>
					<button type="submit">Generate PLY <span aria-hidden="true">↗</span></button><p data-splat-job-status role="status">Ready to generate · local assets work offline</p>
				</form>
				<dl class="splat-telemetry"><div><dt>Backend</dt><dd data-splat-backend>Detecting renderer…</dd></div><div><dt>Splats</dt><dd data-splat-count>—</dd></div><div><dt>Tet cage</dt><dd data-splat-cage>—</dd></div></dl>
				<p class="splat-footnote">Up axis Z · grid resolution 5 · 12 kPa baseline</p>
			</aside>
		</div>
	</main>
}
