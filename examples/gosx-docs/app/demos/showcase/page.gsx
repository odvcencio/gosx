package showcase

import "m31labs.dev/gosx/signal"

type ConfiguratorControlProps struct {
	InitialPreset int32
}

//gosx:island
component ConfiguratorControl(props: ConfiguratorControlProps) {
	preset := signal.New(props.InitialPreset)
	nextPreset := func() { preset.Set((preset.Get() + 1) % 3) }
	resetPreset := func() { preset.Set(props.InitialPreset) }
	return <div class="showcase-aot-island" aria-label="Sub-5 KiB AOT scalar island">
		<span class="showcase-aot-island__label">AOT Preset Slot:</span>
		<strong class="showcase-aot-island__value" aria-live="polite">{preset.Get()}</strong>
		<button type="button" class="showcase-btn" onClick={nextPreset}>Cycle slot</button>
		<button type="button" class="showcase-btn showcase-btn--ghost" onClick={resetPreset}>Reset</button>
	</div>
}

func Page() Node {
	return <section class="showcase-showcase" aria-labelledby="showcase-title" data-showcase-mode={data.mode}>
		<header class="showcase-header">
			<div class="showcase-header__copy">
				<p class="showcase-eyebrow">GoSX v0.62+ Pre-v1 Capabilities</p>
				<h1 id="showcase-title" class="showcase-title">v0.62+ Showcase Proofs</h1>
				<p class="showcase-subtitle">
					Interactive proof routes spanning 64-bit 16 km world streaming, sub-5 KiB AOT WASM islands, 16-player deterministic rollback, and two-way motion studio diagnostics.
				</p>
			</div>
			<div class="showcase-header__links">
				<a class="showcase-back-link" href="/demos" data-gosx-link="true">← All demos</a>
			</div>
		</header>
		<nav class="showcase-tabs" aria-label="showcase proof modes">
			<Each of={data.tabs} as="tab">
				<a
					class="showcase-tab"
					href={tab.Href}
					data-gosx-link="true"
					data-showcase-tab={tab.Slug}
					aria-current={tab.Active ? "page" : nil}
				>
					<span class="showcase-tab__title">{tab.Title}</span>
					<span class="showcase-tab__summary">{tab.Summary}</span>
				</a>
			</Each>
		</nav>
		<div class="showcase-subroutes" aria-label="Direct canonical sub-routes">
			<span>Canonical routes:</span>
			<Each of={data.tabs} as="tab">
				<a href={tab.SubHref} data-gosx-link="true">{tab.SubHref}</a>
			</Each>
		</div>
		<div class="showcase-stage">
			<div class="showcase-canvas">
				<Scene3D {...data.scene} props={data.lazyFeatureProps} stats={false} class={data.sceneClass} />
			</div>
			<aside class="showcase-panel" aria-label="Active showcase proof telemetry">
				<If cond={data.isArchipelago}>
					<div class="showcase-card">
						<p class="showcase-card__eyebrow">Route 1 · /demos/showcase/archipelago</p>
						<h2>Procedural Archipelago</h2>
						<dl class="showcase-metrics">
							<div><dt>World extent</dt><dd>{data.archipelago.WorldExtentKM} km</dd></div>
							<div><dt>Camera world</dt><dd>{data.archipelago.CameraWorld}</dd></div>
							<div><dt>Origin cell</dt><dd>{data.archipelago.OriginCell}</dd></div>
							<div><dt>Rebased local</dt><dd>{data.archipelago.LocalOffset}</dd></div>
							<div><dt>Stream cells</dt><dd>{data.archipelago.StreamCells}</dd></div>
							<div><dt>Elio Synth binary</dt><dd>{data.archipelago.SynthBinaryBytes} B</dd></div>
							<div><dt>Worklet HRTF ITD</dt><dd>{data.archipelago.HRTFITDMicros} µs</dd></div>
							<div><dt>Occlusion LPF</dt><dd>{data.archipelago.OcclusionCutoff} Hz</dd></div>
						</dl>
						<p class="showcase-chunks">Content-gated chunks: vsm, gi, gpu-bvh, elio-synth</p>
					</div>
				</If>
				<If cond={data.isConfigurator}>
					<div class="showcase-card">
						<p class="showcase-card__eyebrow">Route 2 · /demos/showcase/configurator</p>
						<h2>Sub-5 KiB AOT Configurator</h2>
						<ConfiguratorControl {...data.controlProps} />
						<dl class="showcase-metrics">
							<div><dt>AOT raw WASM</dt><dd>{data.configurator.AOTRawBytes} B</dd></div>
							<div><dt>AOT Brotli</dt><dd>{data.configurator.AOTBrotliBytes} B</dd></div>
							<div><dt>HTMLSurface mode</dt><dd>{data.configurator.HTMLRenderMode}</dd></div>
							<div><dt>Upload bridge</dt><dd>{data.configurator.HTMLUploadSource}</dd></div>
							<div><dt>Active variant</dt><dd>{data.configurator.Variant}</dd></div>
							<div><dt>Path Tracer</dt><dd>{data.configurator.PathTracerEnabled ? "enabled" : "gated off"}</dd></div>
						</dl>
						<div class="showcase-actions">
							<a
								class="showcase-btn"
								href="/demos/showcase?mode=configurator&variant=obsidian"
								data-gosx-link="true"
							>Obsidian</a>
							<a
								class="showcase-btn"
								href="/demos/showcase?mode=configurator&variant=titanium"
								data-gosx-link="true"
							>Titanium</a>
							<a
								class="showcase-btn"
								href="/demos/showcase?mode=configurator&variant=copper"
								data-gosx-link="true"
							>Copper</a>
							<a
								class="showcase-btn showcase-btn--ghost"
								href={"/demos/showcase?mode=configurator&variant=" + data.configurator.Variant + "&pt=1"}
								data-gosx-link="true"
							>Enable Path Tracer</a>
						</div>
					</div>
				</If>
				<If cond={data.isArena}>
					<div class="showcase-card">
						<p class="showcase-card__eyebrow">Route 3 · /demos/showcase/arena</p>
						<h2>16-Player Rollback Arena</h2>
						<dl class="showcase-metrics">
							<div><dt>Players</dt><dd>{data.arena.PlayerCount} ({data.arena.ActiveMaskHex})</dd></div>
							<div><dt>Simulated ticks</dt><dd>{data.arena.Ticks}</dd></div>
							<div><dt>Rollback test</dt><dd>tick {data.arena.RollbackAtTick} (-{data.arena.RollbackDepth})</dd></div>
							<div><dt>Replay bytes</dt><dd>{data.arena.ReplayBytes} B</dd></div>
							<div><dt>Final state hash</dt><dd>{data.arena.FinalHashHex}</dd></div>
							<div><dt>Zero divergence</dt><dd>{data.arena.ZeroDivergence ? "verified" : "mismatch"}</dd></div>
						</dl>
						<p class="showcase-chunks">Content-gated chunks: none (0 extra Lazy bytes)</p>
					</div>
				</If>
				<If cond={data.isStudio}>
					<div class="showcase-card">
						<p class="showcase-card__eyebrow">Route 4 · /demos/showcase/studio</p>
						<h2>Motion Studio</h2>
						<dl class="showcase-metrics">
							<div><dt>Commit route</dt><dd>{data.studio.CommitEndpoint}</dd></div>
							<div><dt>W3C traceparent</dt><dd>{data.studio.Traceparent}</dd></div>
							<div><dt>AST field edit</dt><dd>{data.studio.EditField} ({data.studio.EditByteRange})</dd></div>
							<div><dt>Old literal</dt><dd>{data.studio.EditOldText}</dd></div>
							<div><dt>New literal</dt><dd>{data.studio.EditNewText}</dd></div>
							<div><dt>Selena ABI</dt><dd>{data.studio.SelenaABI}</dd></div>
							<div><dt>LSP symbols</dt><dd>{data.studio.LSPMaterials} mat / {data.studio.LSPBindings} bind / {data.studio.LSPKernels} kernel</dd></div>
						</dl>
					</div>
				</If>
			</aside>
		</div>
	</section>
}
