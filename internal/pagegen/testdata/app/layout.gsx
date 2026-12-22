package app

func Layout() Node {
	return <div class="shell">
		<header><Link href="/static">Home</Link></header>
		<Slot />
	</div>
}
