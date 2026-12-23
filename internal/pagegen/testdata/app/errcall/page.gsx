package app

func Card(props any) Node {
	return <div title={props.title}>{children}</div>
}

func Page() Node {
	return <main><Card title={boom("callattr")}><p>static child</p></Card></main>
}
