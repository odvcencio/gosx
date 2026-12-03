package studio

func Page() Node {
	return <section class="moonshot-subpage" aria-labelledby="studio-title" data-traceparent={data.proof.Traceparent}>
		<header class="moonshot-subpage__header">
			<div>
				<p class="moonshot-subpage__eyebrow">Moonshot Showcase · 04 / 04</p>
				<h1 id="studio-title">Lantern Two-Way Studio</h1>
				<p class="moonshot-subpage__subtitle">
					Safe AST-verified literal writeback on <code>/gosx/dev/studio</code>, end-to-end W3C <code>traceparent</code> propagation, Selena ABI v3 override specs, and cross-language <code>.sel</code>/<code>.elio</code> LSP analysis.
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
				<Scene3D {...data.scene} props={data.moonshotProps} stats={false} class="moonshot-studio" />
			</div>
			<aside class="moonshot-subpage__panel" aria-label="Lantern Studio telemetry">
				<h2>Verified Runtime Contract</h2>
				<dl class="moonshot-subpage__metrics">
					<div><dt>Commit endpoint</dt><dd>{data.proof.CommitEndpoint}</dd></div>
					<div><dt>W3C traceparent</dt><dd>{data.proof.Traceparent}</dd></div>
					<div><dt>Trace ID</dt><dd>{data.proof.TraceID}</dd></div>
					<div><dt>Edit target</dt><dd>{data.proof.EditNodeID}.{data.proof.EditField}</dd></div>
					<div><dt>Byte range</dt><dd>{data.proof.EditByteRange}</dd></div>
					<div><dt>Old literal</dt><dd>{data.proof.EditOldText}</dd></div>
					<div><dt>New literal</dt><dd>{data.proof.EditNewText}</dd></div>
					<div><dt>Selena ABI</dt><dd>{data.proof.SelenaABI}</dd></div>
					<div><dt>LSP cross-index</dt><dd>{data.proof.LSPMaterials} mat · {data.proof.LSPBindings} bind · {data.proof.LSPKernels} kernel</dd></div>
					<div><dt>LSP diagnostics</dt><dd>{data.proof.LSPDiagnostics}</dd></div>
				</dl>
				<p class="moonshot-subpage__note">Content-gated Moonshot chunks: none (0 extra lazy URLs).</p>
			</aside>
		</div>
	</section>
}
