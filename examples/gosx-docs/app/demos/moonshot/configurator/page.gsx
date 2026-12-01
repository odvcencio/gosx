package configurator

import "m31labs.dev/gosx/signal"

type SlotControlProps struct {
	InitialSlot int32
}

//gosx:island
component SlotControl(props: SlotControlProps) {
	slot := signal.New(props.InitialSlot)
	advance := func() { slot.Set((slot.Get() + 1) % 3) }
	reset := func() { slot.Set(props.InitialSlot) }
	return <div class="moonshot-aot-island" aria-label="AOT scalar slot control">
		<span>AOT Slot:</span>
		<strong aria-live="polite">{slot.Get()}</strong>
		<button type="button" class="moonshot-btn" onClick={advance}>Next</button>
		<button type="button" class="moonshot-btn moonshot-btn--ghost" onClick={reset}>Reset</button>
	</div>
}

func Page() Node {
	return <section class="moonshot-subpage" aria-labelledby="configurator-title">
		<header class="moonshot-subpage__header">
			<div>
				<p class="moonshot-subpage__eyebrow">Moonshot Showcase · 02 / 04</p>
				<h1 id="configurator-title">Sub-5 KiB AOT Configurator</h1>
				<p class="moonshot-subpage__subtitle">
					Standalone <code>ScalarDOMV1</code> AOT WASM island, interactive <code>HTMLSurface</code> v2 raycast &amp; wheel routing, <code>@scene3d</code> v2 CSS uniforms, and opt-in Path Tracer gating.
				</p>
			</div>
			<a class="moonshot-subpage__back" href="/demos/moonshot" data-gosx-link="true">← Moonshot hub</a>
		</header>
		<nav class="moonshot-subnav" aria-label="Moonshot showcase routes">
			<Each of={data.tabs} as="tab">
				<a
					class="moonshot-subnav__link"
					href={tab.SubHref}
					data-gosx-link="true"
					aria-current={tab.Active ? "page" : nil}
				>{tab.Title}</a>
			</Each>
		</nav>
		<div class="moonshot-subpage__grid">
			<div class="moonshot-subpage__canvas">
				<Scene3D {...data.scene} props={data.moonshotProps} stats={false} class="moonshot-configurator" />
			</div>
			<aside class="moonshot-subpage__panel" aria-label="Configurator telemetry">
				<h2>Verified Runtime Contract</h2>
				<SlotControl {...data.slotProps} />
				<dl class="moonshot-subpage__metrics">
					<div><dt>AOT raw WASM</dt><dd>{data.proof.AOTRawBytes} B</dd></div>
					<div><dt>AOT Brotli</dt><dd>{data.proof.AOTBrotliBytes} B</dd></div>
					<div><dt>HTMLSurface mode</dt><dd>{data.proof.HTMLRenderMode}</dd></div>
					<div><dt>Upload staging</dt><dd>{data.proof.HTMLUploadSource}</dd></div>
					<div><dt>Wheel routed</dt><dd>{data.proof.HTMLWheelRouted ? "true" : "false"}</dd></div>
					<div><dt>Variant</dt><dd>{data.proof.Variant}</dd></div>
					<div><dt>Path Tracer</dt><dd>{data.proof.PathTracerEnabled ? "enabled (pt=1)" : "gated off"}</dd></div>
				</dl>
				<div class="moonshot-actions">
					<a
						class="moonshot-btn"
						href="/demos/moonshot/configurator?variant=obsidian"
						data-gosx-link="true"
					>Obsidian</a>
					<a
						class="moonshot-btn"
						href="/demos/moonshot/configurator?variant=titanium"
						data-gosx-link="true"
					>Titanium</a>
					<a class="moonshot-btn" href="/demos/moonshot/configurator?variant=copper" data-gosx-link="true">Copper</a>
					<a
						class="moonshot-btn moonshot-btn--ghost"
						href={"/demos/moonshot/configurator?variant=" + data.proof.Variant + "&pt=1"}
						data-gosx-link="true"
					>Opt-in Path Tracer</a>
				</div>
			</aside>
		</div>
	</section>
}
