package docs

func Page() Node {
	return <figcaption class="geometry-zoo__caption">
		<div class="geometry-zoo__subject">
			<h2>{data.title}</h2>
			<p>{data.description}</p>
		</div>
		<div class="geometry-zoo__controls" role="group" aria-label="Simulation controls">
			<span class="geometry-zoo__load">{data.loadLabel}</span>
			<a class="geometry-zoo__action" href={data.actionURL} data-gosx-native="true">{data.action}</a>
			<a class="geometry-zoo__reset" href={data.resetURL} data-gosx-native="true">Restart</a>
		</div>
	</figcaption>
}
