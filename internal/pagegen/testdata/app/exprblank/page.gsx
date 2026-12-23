package app

func Page() Node {
	return <main>
		<p title={data.missing.deep}>{data.missing.Trim()}|{data.missing.deep}</p>
		<p>{data.tags}|{data.none}</p>
		<p title={data.row.type}>{"a " + (data.on ? "x" : "y")}</p>
	</main>
}
