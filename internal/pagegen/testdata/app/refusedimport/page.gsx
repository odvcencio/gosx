package app

import "example.test/app/user"

func Card(props any) Node {
	return <div><If when={!props.locked}><p>guarded</p></If></div>
}

func Page() Node {
	return <main><Card locked={user.Locked} /></main>
}
