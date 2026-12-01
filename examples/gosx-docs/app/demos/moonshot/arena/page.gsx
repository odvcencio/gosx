package arena

func Page() Node {
	return <section class="moonshot-subpage" aria-labelledby="arena-title">
		<header class="moonshot-subpage__header">
			<div>
				<p class="moonshot-subpage__eyebrow">Moonshot Showcase · 03 / 04</p>
				<h1 id="arena-title">16-Player Rollback Arena</h1>
				<p class="moonshot-subpage__subtitle">
					16-seat deterministic simulation, 4-tick rollback resimulation at tick 48, <code>netplay.Replay</code> binary round-trip verification across 128 ticks, and zero Moonshot chunk overhead.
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
				<Scene3D {...data.scene} props={data.moonshotProps} stats={false} class="moonshot-arena" />
			</div>
			<aside class="moonshot-subpage__panel" aria-label="Arena rollback telemetry">
				<h2>Verified Runtime Contract</h2>
				<dl class="moonshot-subpage__metrics">
					<div><dt>Active seats</dt><dd>{data.proof.PlayerCount} ({data.proof.ActiveMaskHex})</dd></div>
					<div><dt>Simulated ticks</dt><dd>{data.proof.Ticks}</dd></div>
					<div><dt>Rollback injection</dt><dd>tick {data.proof.RollbackAtTick} (depth {data.proof.RollbackDepth})</dd></div>
					<div><dt>Replay checks</dt><dd>{data.proof.ReplayChecks}</dd></div>
					<div><dt>Replay size</dt><dd>{data.proof.ReplayBytes} B</dd></div>
					<div><dt>Identity prefix</dt><dd>{data.proof.IdentityHex}</dd></div>
					<div><dt>Final checksum</dt><dd>{data.proof.FinalHashHex}</dd></div>
					<div><dt>Zero divergence</dt><dd>{data.proof.ZeroDivergence ? "verified" : "mismatch"}</dd></div>
				</dl>
				<div class="moonshot-actions">
					<a class="moonshot-btn" href="/demos/moonshot/arena?ticks=64" data-gosx-link="true">64 ticks</a>
					<a class="moonshot-btn" href="/demos/moonshot/arena?ticks=128" data-gosx-link="true">128 ticks</a>
				</div>
				<p class="moonshot-subpage__note">Content-gated Moonshot chunks: none (0 extra lazy URLs).</p>
			</aside>
		</div>
	</section>
}
