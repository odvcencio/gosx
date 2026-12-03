package archipelago

func Page() Node {
	return <section class="moonshot-subpage" aria-labelledby="archipelago-title">
		<header class="moonshot-subpage__header">
			<div>
				<p class="moonshot-subpage__eyebrow">Moonshot Showcase · 01 / 04</p>
				<h1 id="archipelago-title">Procedural Archipelago</h1>
				<p class="moonshot-subpage__subtitle">
					64-bit <code>FloatingOriginState</code> 16 km rebasing, deterministic 512 m <code>worldstream</code> cells, &lt;2 KiB <code>assetpipe/synth</code> binary recipes, VSM, GI, and Worklet HRTF occlusion audio.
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
				<Scene3D {...data.scene} props={data.moonshotProps} stats={false} class="moonshot-archipelago" />
			</div>
			<aside class="moonshot-subpage__panel" aria-label="Archipelago telemetry">
				<h2>Verified Runtime Contract</h2>
				<dl class="moonshot-subpage__metrics">
					<div><dt>World extent</dt><dd>{data.proof.WorldExtentKM} km</dd></div>
					<div><dt>Camera world</dt><dd>{data.proof.CameraWorld}</dd></div>
					<div><dt>Origin cell</dt><dd>{data.proof.OriginCell}</dd></div>
					<div><dt>Local offset</dt><dd>{data.proof.LocalOffset}</dd></div>
					<div><dt>Stream cells</dt><dd>{data.proof.StreamCells}</dd></div>
					<div><dt>Manifest digest</dt><dd>{data.proof.StreamDigest}</dd></div>
					<div><dt>Elio Synth ELSY</dt><dd>{data.proof.SynthBinaryBytes} B (JSON {data.proof.SynthJSONBytes} B)</dd></div>
					<div><dt>HRTF ITD (65°)</dt><dd>{data.proof.HRTFITDMicros} µs</dd></div>
					<div><dt>Occlusion cutoff</dt><dd>{data.proof.OcclusionCutoff} Hz</dd></div>
					<div><dt>Stereo RMS (L/R)</dt><dd>{data.proof.LeftRMS} / {data.proof.RightRMS}</dd></div>
				</dl>
				<p class="moonshot-subpage__note">Content-gated Moonshot chunks: <code>vsm</code>, <code>gi</code>, <code>gpu-bvh</code>, <code>elio-synth</code>.</p>
			</aside>
		</div>
	</section>
}
