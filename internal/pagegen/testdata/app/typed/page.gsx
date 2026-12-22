package app

type PageProps struct {
	Title string
	Note  string
	Count int
	Open  bool
}

type BadgeProps struct {
	Label string
}

component Badge(props: BadgeProps) {
	return <span class="badge" data-label={props.Label}>{props.Label}</span>
}

component Page(props: PageProps) {
	return <section data-count={props.Count} data-open={props.Open} hidden={props.Open}>
		<h1>{props.Title}</h1>
		<p title={props.Note}>{props.Note}</p>
		<output>{props.Count}</output>
		<Badge Label="fixed" />
		<Badge Label={props.Title} />
	</section>
}
