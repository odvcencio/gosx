package app

func Form(props any) Node {
	return <div class="own" title={props.title}><If when={data.active}>{children}</If></div>
}

func Page() Node {
	return <main><Form title={data.user.name}><p>content</p></Form><Link href="/static">Static</Link></main>
}
