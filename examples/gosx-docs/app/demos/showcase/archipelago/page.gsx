package archipelago

func Page() Node {
	return <section class="showcase-subpage" aria-labelledby="archipelago-title">
		<header class="showcase-subpage__header">
			<div>
				<p class="showcase-subpage__eyebrow">Lazy Showcase · 01 / 04</p>
				<h1 id="archipelago-title">Procedural Archipelago</h1>
				<p class="showcase-subpage__subtitle">
					64-bit <code>FloatingOriginState</code> 16 km rebasing, deterministic 512 m <code>worldstream</code> cells, &lt;2 KiB <code>assetpipe/synth</code> binary recipes, VSM, GI, and Worklet HRTF occlusion audio.
				</p>
			</div>
			<a class="showcase-subpage__back" href="/demos/showcase" data-gosx-link="true">← Lazy hub</a>
		</header>
		<nav class="showcase-subnav" aria-label="Lazy showcase routes">
			<Each of={data.tabs} as="tab">
				<a
					class="showcase-subnav__link"
					href={tab.SubHref}
					data-gosx-link="true"
					aria-current={tab.Active ? "page" : nil}
				>{tab.Title}</a>
			</Each>
		</nav>
		<div class="showcase-subpage__grid">
			<div class="showcase-subpage__canvas">
				<Scene3D {...data.scene} props={data.lazyFeatureProps} stats={false} class="showcase-archipelago" />
			</div>
			<aside class="showcase-subpage__panel" aria-label="Archipelago telemetry">
				<h2>Verified Runtime Contract</h2>
				<dl class="showcase-subpage__metrics">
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
				<p class="showcase-subpage__note">Content-gated Lazy chunks: <code>vsm</code>, <code>gi</code>, <code>gpu-bvh</code>, <code>elio-synth</code>.</p>
			</aside>
		</div>
	</section>
}
