package app

func Tree() Node {
	return <ul><Tree /><Tree /></ul>
}

func Page() Node {
	return <main><Tree /></main>
}
