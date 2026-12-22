package app

func Card(props any) Node {
	return <div class="card" data-kind={props.kind}>
		<h2>{props.title}</h2>
		{children}
	</div>
}

func Page() Node {
	return <main {...data.attrs}>
		<If when={data.active}><p>on</p></If>
		<If when={data.missing} fallback="off <here>"><p>never</p></If>
		<Show when={data.total > 1}><p>{data.total * 2}</p></Show>
		{data.active && <b>conditional</b>}
		<Each of={data.empty} empty="nothing here"><i>x</i></Each>
		<Each of={data.lookup}><i data-key={itemKey}>{item}</i></Each>
		<Card kind="a" title={data.user.name}><span>{data.total}</span></Card>
		<Card {...data.card} />
		<Link href="/static" class="l" prefetch="hover">Static</Link>
		<Link href={data.here} current="ancestor">Here</Link>
		<Form action="/save" method="post"><input name="q" value={data.user.name} /></Form>
		<ActionForm actionName="save"><button>Save</button></ActionForm>
		<form method="get" data-gosx-managed><input type="search" {...data.attrs} /></form>
		<form method="post" action={data.here}></form>
		<br />
		<Motion preset="fade"><p>{data.user.name}</p></Motion>
		<Unknown label={data.user.name}><em>inside</em></Unknown>
		<>{data.html}{"a literal"}{len(data.rows)}{data.rows[0].name}</>
		<p>{data.flag ? "yes" : "no"}</p>
	</main>
}
