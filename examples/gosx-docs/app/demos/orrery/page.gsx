package docs

func Page() Node {
	return <section class="orrery" aria-label="Lodestar Meridian" role="region" data-gosx-scene3d-control-scope>
		<div class="orrery__layout">
			<header class="orrery__intro">
				<p class="orrery__eyebrow">A Scene3D animation study</p>
				<h1>
					Lodestar Meridian
					<span>A clockwork sky</span>
				</h1>
				<p class="orrery__copy">
					Follow three planets around a levitating heart. Pause the clock to inspect any moment.
				</p>
				<p class="orrery__shows">
					What this shows: a whole choreography declared as typed animation data, with no bespoke script. Motion blur, auto exposure, and TAA finish the frame.
					<a
						href="https://github.com/odvcencio/gosx/blob/main/docs/scene3d-timeline.md"
						target="_blank"
						rel="noopener noreferrer"
					>Scene3D timeline guide</a>
				</p>
			</header>
			<div class="orrery__canvas gosx-scene3d-poster-stage" data-gosx-scene3d-poster-stage>
				<img
					class="gosx-scene3d-poster"
					src="/demos/posters/orrery.webp"
					alt=""
					width="1000"
					height="625"
					decoding="async"
					fetchpriority="high"
				 />
				<Scene3D {...data.scene} stats={false} />
			</div>
			<div class="demo-orbit" role="group" aria-label="Camera controls">
				<button type="button" data-gosx-scene3d-orbit="left" aria-label="Orbit left">←</button>
				<button type="button" data-gosx-scene3d-orbit="right" aria-label="Orbit right">→</button>
				<button type="button" data-gosx-scene3d-orbit="zoom-out" aria-label="Zoom out">−</button>
				<button type="button" data-gosx-scene3d-orbit="zoom-in" aria-label="Zoom in">+</button>
				<button type="button" data-gosx-scene3d-orbit="reset">Reset view</button>
			</div>
			<div class="orrery__overlay">
				<ol class="orrery__phases" aria-label="Demonstration cycle phases">
					<li>
						<span class="orrery__phase-time">0–3 s · ignition</span>
						The heart ramps from banked embers to cruise brightness.
					</li>
					<li>
						<span class="orrery__phase-time">always · procession</span>
						Three planets ride closed circular keys at 6 s, 8 s, and 12 s periods while the armatures precess.
					</li>
					<li>
						<span class="orrery__phase-time">12–14.4 s · transit</span>
						A dark moon crosses the heart's face; mid-transit at 13.2 s fires the flare and halo pulse on the same beat.
					</li>
					<li>
						<span class="orrery__phase-time">24 s · cycle</span>
						First and last keys match, so the loop never pops.
					</li>
				</ol>
				<div class="orrery__details">
					<details class="orrery__technical">
						<summary>Motion and render notes</summary>
						<ul class="orrery__budgets" aria-label="Declared rendering and animation budgets">
							<li>17 stable nodes</li>
							<li>4 animation channels in 1 clip</li>
							<li>2 material key tracks</li>
							<li>220 seeded stars</li>
							<li>≤45k expanded vertices</li>
							<li>60 frames per second (FPS) cap</li>
							<li>device pixel ratio (DPR) ≤ 1.5</li>
							<li>720p render and post FX</li>
							<li>1024px shadow</li>
						</ul>
						<p class="orrery__motion-note">
							This scene animates continuously by design. Pause or resume the clockwork with the control below — the runtime freezes the scene clock exactly and continues from the same pose. Under the reduced-motion preference, GoSX suppresses this canvas's animation loop entirely and renders the composed opening pose as a still.
						</p>
					</details>
					<button type="button" class="orrery__pause" data-gosx-scene3d-animation-toggle aria-pressed="false">
						<span class="orrery__pause-label orrery__pause-label-pause">Pause the clockwork</span>
						<span class="orrery__pause-label orrery__pause-label-play">Resume the clockwork</span>
					</button>
					<p class="orrery__controls">
						Drag or swipe to orbit · scroll or pinch to zoom
						<span>
							Keyboard: arrows explore · +/− zoom · Home restores the opening view
						</span>
					</p>
				</div>
			</div>
		</div>
	</section>
}
