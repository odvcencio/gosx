package app

func Guard(locked bool) Node {
	return <div><If when={!locked}><p>guarded</p></If></div>
}

func Page() Node {
	return <main><Guard /></main>
}
