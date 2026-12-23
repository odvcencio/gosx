package app

var signedOut = true

func Page() Node {
	return <main><If when={!signedOut}><p>guarded</p></If></main>
}
