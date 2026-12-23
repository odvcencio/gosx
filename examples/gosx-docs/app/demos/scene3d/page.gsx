package docs

func Page() Node {
	return <figcaption class="geometry-zoo__caption">
		<div class="geometry-zoo__subject">
			<h2>{data.title}</h2>
			<p>{data.description}</p>
		</div>
	</figcaption>
}
