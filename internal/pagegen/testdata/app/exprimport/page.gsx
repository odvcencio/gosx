package app

import "example.test/app/user"

const label = "x"

func Card(title string) Node {
	return <b>{title}</b>
}

func Page() Node {
	return <main><p title={label}>{user.Name}</p><Card /></main>
}
