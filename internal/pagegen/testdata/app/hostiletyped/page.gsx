package app

type PageProps struct {
	Value string
}

type TagProps struct {
	Value string
}

component Tag(props: TagProps) {
	return <i title={props.Value} class={props.Value}>{props.Value}</i>
}

component Page(props: PageProps) {
	return <main class={props.Value} style={props.Value} title={props.Value}>
		<a href={props.Value}>{props.Value}</a>
		<img src={props.Value} alt={props.Value} />
		<Tag Value={props.Value} />
	</main>
}
