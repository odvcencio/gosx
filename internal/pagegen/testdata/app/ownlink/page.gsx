package app

import "example.test/app/user"

func Link(props any) Node {
	return <Link href={props.href} class="own">{children}</Link>
}

func Row(item any) Node {
	return <li class={item.tone}><Link href={item.href}>{item.name}</Link></li>
}

func Page() Node {
	return <main><ul><Each of={data.rows} as="entry"><Row item={entry} /></Each></ul><p>{data.user.name}{user.name}</p></main>
}
