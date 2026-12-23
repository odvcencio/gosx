package app

func Form(props any) Node {
	return guard(<form>{children}</form>)
}

func Page() Node {
	return <main><Form><p>guarded</p></Form></main>
}
