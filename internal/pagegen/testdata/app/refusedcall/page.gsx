package app

func Guard(props any) Node {
	if data.active {
		return <div>{children}</div>
	}
	return <p>Sign in</p>
}

func Page() Node {
	return <main><Guard><p>guarded</p></Guard></main>
}
