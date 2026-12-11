package eulerian

func Page() Node {
	return <section class="eulerian" aria-labelledby="eulerian-title">
		<div class="eulerian-copy">
			<header>
				<h1 id="eulerian-title">Smoke around a cylinder</h1>
				<p>Watch the plume split and curl. Take control to paint smoke into the flow.</p>
			</header>
			<dl class="eulerian-specs">
				<div><dt>Grid</dt><dd>96 × 136 cells</dd></div>
				<div><dt>Pressure</dt><dd>Eos-calibrated projection</dd></div>
			</dl>
			<div
				class="eulerian-controls"
				data-worker={data.streamURL}
				data-wasm={data.wasm}
				data-wasm-shim={data.wasmShim}
			>
				<h2>Shape the wake</h2>
				<button type="button" data-smoke-start="" disabled={!data.experimentReady}>Try the controls</button>
				<p class="eulerian-control-status" role="status" hidden></p>
				<form data-smoke-settings="" hidden>
					<div class="eulerian-slider">
						<label for="eulerian-lift">Plume speed</label>
						<output for="eulerian-lift">1.00×</output>
						<input id="eulerian-lift" name="lift" type="range" min="0.8" max="1.25" step="0.05" value="1" />
					</div>
					<div class="eulerian-slider">
						<label for="eulerian-wind">Inlet crosswind</label>
						<output for="eulerian-wind">0.00</output>
						<input id="eulerian-wind" name="crosswind" type="range" min="-0.9" max="0.9" step="0.1" value="0" />
					</div>
					<div class="eulerian-slider">
						<label for="eulerian-curl">Curl strength</label>
						<output for="eulerian-curl">5.2</output>
						<input id="eulerian-curl" name="curl" type="range" min="0" max="8" step="0.2" value="5.2" />
					</div>
					<div class="eulerian-control-actions">
						<button type="button" data-smoke-puff="">Add a puff</button>
						<button type="button" data-smoke-reset="">Reset plume</button>
						<button type="button" data-smoke-stop="">Back to live</button>
					</div>
				</form>
			</div>
			<a href="/demos/fluid">Velocity field demo</a>
		</div>
		<figure class="eulerian-study">
			<div class="eulerian-stage">
				<Scene3D id="eulerian-plume" {...data.scene}>
					<div class="eulerian-preview">
						<img
							src="/demos/posters/eulerian.webp"
							width="960"
							height="600"
							alt="Smoke curling around the cylinder"
						 />
						<strong>Smoke preview</strong>
						<p>Live smoke needs WebGL2 or WebGPU.</p>
						<a href="/demos/eulerian" data-gosx-native="true">Retry live smoke</a>
					</div>
				</Scene3D>
				<p class="eulerian-connection" role="status">Connecting to live smoke…</p>
			</div>
			<figcaption>
				<span>Smoke density</span>
				<span class="eulerian-legend">Low <i aria-hidden="true"></i> High</span>
			</figcaption>
		</figure>
	</section>
}
