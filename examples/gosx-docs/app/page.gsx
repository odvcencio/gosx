package docs

func Page() Node {
	return <div class="home">
		<section class="hero" aria-labelledby="home-title">
			<div class="hero__scene" aria-hidden="true">
				<Scene3D {...data.heroScene} />
			</div>
			<div class="hero__overlay">
				<div class="hero__lockup">
					<p class="hero__kicker kicker">Go-authored from request to GPU</p>
					<h1 id="home-title" class="hero__title chrome-text">GoSX</h1>
					<p class="hero__tagline">
						Build server-rendered applications, interactive tools, realtime systems, and GPU scenes in Go&mdash;without a JavaScript app toolchain.
					</p>
					<div class="hero__actions">
						<a href="/docs/getting-started" data-gosx-link="true" class="btn btn--gold">Start with GoSX</a>
						<a href="/demos" data-gosx-link="true" class="btn btn--ghost">See it running</a>
					</div>
					<ul class="hero__facts" aria-label="Platform summary">
						<li>Server HTML</li>
						<li>Strict, typed GSX</li>
						<li>Go/WASM islands</li>
					</ul>
				</div>
			</div>
			<div class="hero__scroll" aria-hidden="true">
				<span class="hero__scroll-indicator"></span>
			</div>
		</section>
		<section class="runtime-map" aria-labelledby="runtime-map-title">
			<div class="section-shell">
				<header
					class="section-heading"
					data-gosx-motion
					data-gosx-motion-trigger="view"
					data-gosx-motion-preset="slide-up"
				>
					<p class="kicker">The execution model</p>
					<h2 id="runtime-map-title">
						Five surfaces. Use only what the feature needs.
					</h2>
					<p>
						A GoSX page starts on the server. Interactivity, graphics, and shared state are explicit upgrades&mdash;not a runtime tax paid by every route.
					</p>
				</header>
				<ol class="runtime-map__list">
					<Each of={data.runtimeSurfaces} as="surface">
						<li
							class="runtime-card"
							data-gosx-motion
							data-gosx-motion-trigger="view"
							data-gosx-motion-preset="slide-up"
						>
							<div class="runtime-card__head">
								<span class="runtime-card__num" aria-hidden="true">{surface.num}</span>
								<h3>{surface.name}</h3>
							</div>
							<p>{surface.purpose}</p>
							<span class="runtime-card__cost">{surface.cost}</span>
						</li>
					</Each>
				</ol>
			</div>
		</section>
		<section class="gpu-story" aria-labelledby="gpu-story-title">
			<div class="gpu-story__inner section-shell">
				<div
					class="gpu-story__copy"
					data-gosx-motion
					data-gosx-motion-trigger="view"
					data-gosx-motion-preset="slide-up"
				>
					<p class="kicker">Scene3D + Selena + Elio</p>
					<h2 id="gpu-story-title">
						One scene graph. RenderGraph DAG. Two GPU backends.
					</h2>
					<p>
						Scene3D lowers typed Go scenes into a declarative RenderGraph DAG with aliased render targets. Elio ComputeGraph executes GPU simulation and culling passes, while Selena Surface v2 compiles each
						<code>.sel</code>
						shader to WGSL for WebGPU and GLES for WebGL2&mdash;giving every study WebGPU/WebGL2 parity without a second hand-written backend.
					</p>
					<div class="gpu-story__actions">
						<a href="/demos/water" data-gosx-link="true" class="showcase__link">Run the water system</a>
						<a href="/docs/scene3d" data-gosx-link="true" class="showcase__link">Read the Scene3D model</a>
						<a href="/capabilities" data-gosx-link="true" class="showcase__link">Inspect backend parity</a>
					</div>
				</div>
				<div
					class="pipeline"
					aria-label="GoSX graphics pipeline"
					data-gosx-motion
					data-gosx-motion-trigger="view"
					data-gosx-motion-preset="slide-up"
				>
					<div class="pipeline__source">
						<span class="pipeline__label">Author once in Go</span>
						<strong>SceneIR + Elio ComputeGraph + Selena</strong>
					</div>
					<div class="pipeline__spine" aria-hidden="true"></div>
					<div class="pipeline__graph">
						<span class="pipeline__label">Unified frame schedule</span>
						<strong>RenderGraph DAG &middot; Zero-copy command ring</strong>
					</div>
					<div class="pipeline__spine" aria-hidden="true"></div>
					<div class="pipeline__outputs">
						<div class="pipeline__output pipeline__output--webgpu">
							<span class="pipeline__label">Preferred</span>
							<strong>WebGPU</strong>
							<small>WGSL compute &middot; GTAO/SSR &middot; Volumetrics</small>
						</div>
						<div class="pipeline__output">
							<span class="pipeline__label">Parity</span>
							<strong>WebGL2</strong>
							<small>GLES RenderGraph &middot; VAO/UBO turbo</small>
						</div>
					</div>
					<footer class="pipeline__footer">
						Shared bindings &middot; WebGPU / WebGL2 parity &middot; zero demo JavaScript
					</footer>
				</div>
			</div>
			<div
				class="flagship-strip section-shell"
				aria-labelledby="flagship-strip-title"
				data-gosx-motion
				data-gosx-motion-trigger="view"
				data-gosx-motion-preset="slide-up"
			>
				<div class="flagship-strip__head">
					<div>
						<p class="kicker">Live GPU showcase</p>
						<h3 id="flagship-strip-title">Open a flagship study directly.</h3>
					</div>
					<a href="/demos" data-gosx-link="true" class="showcase__link">Browse all 14 demos</a>
				</div>
				<div class="flagship-strip__grid">
					<Each of={data.flagshipDemos} as="demo">
						<a
							class="flagship-card"
							href={demo.href}
							data-gosx-native={demo.native}
							data-gosx-link="true"
						>
							<div class="flagship-card__media">
								<img src={demo.poster} alt="" width="960" height="600" loading="lazy" decoding="async" />
								<span class="flagship-card__badge">WebGPU &middot; WebGL2</span>
							</div>
							<div class="flagship-card__body">
								<span class="flagship-card__stack">{demo.stack}</span>
								<div class="flagship-card__title-row">
									<h4>{demo.title}</h4>
									<span class="flagship-card__arrow" aria-hidden="true">&rarr;</span>
								</div>
								<p>{demo.summary}</p>
							</div>
						</a>
					</Each>
				</div>
			</div>
		</section>
		<section class="paths" aria-labelledby="paths-title">
			<div class="section-shell">
				<header
					class="section-heading"
					data-gosx-motion
					data-gosx-motion-trigger="view"
					data-gosx-motion-preset="slide-up"
				>
					<p class="kicker">Explore by outcome</p>
					<h2 id="paths-title">
						Start with the kind of system you are building.
					</h2>
				</header>
				<div class="paths__grid">
					<Each of={data.paths} as="path">
						<article
							class="path-card"
							data-gosx-motion
							data-gosx-motion-trigger="view"
							data-gosx-motion-preset="slide-up"
						>
							<span class="path-card__index" aria-hidden="true">{path.num}</span>
							<h3>{path.title}</h3>
							<p>{path.body}</p>
							<span class="path-card__tools">{path.tools}</span>
							<a href={path.href} data-gosx-link="true" class="path-card__link">
								Explore
								{path.title}
							</a>
						</article>
					</Each>
				</div>
			</div>
		</section>
		<section class="site-proof" aria-labelledby="site-proof-title">
			<div class="section-shell">
				<header class="section-heading">
					<p class="kicker">This site is the product</p>
					<h2 id="site-proof-title">
						Follow each surface into a working route.
					</h2>
					<p>
						The guides explain the contract. These production routes exercise it and link back to the exact source and deliberate limits.
					</p>
				</header>
				<div class="site-proof__grid">
					<Each of={data.siteProofs} as="proof">
						<article class="site-proof__card">
							<span>{proof.surface}</span>
							<h3>{proof.title}</h3>
							<p>{proof.body}</p>
							<a href={proof.href} data-gosx-link="true">{proof.cta}</a>
						</article>
					</Each>
				</div>
			</div>
		</section>
		<section class="proof" aria-labelledby="proof-title">
			<div
				class="proof__inner section-shell"
				data-gosx-motion
				data-gosx-motion-trigger="view"
				data-gosx-motion-preset="slide-up"
			>
				<div>
					<p class="kicker">The compact version</p>
					<h2 id="proof-title" class="proof__heading">A platform with explicit boundaries.</h2>
				</div>
				<div class="proof__grid">
					<Each of={data.proofPoints} as="point">
						<div data-gosx-motion data-gosx-motion-trigger="view" data-gosx-motion-preset="slide-up">
							<StatCard value={point.value} label={point.label} />
						</div>
					</Each>
				</div>
			</div>
		</section>
	</div>
}
