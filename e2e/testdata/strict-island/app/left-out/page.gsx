package leftout

import "m31labs.dev/gosx/signal"

//gosx:island
func Tally(props any) Node {
	count := signal.New(props.start)
	increment := func() { count.Set(count.Get() + 1) }
	return <div class="counter">
		<span>{props.label}</span>
		<button id={props.name} onClick={increment}>{count.Get()}</button>
	</div>
}

// Guard leaves its children out when the visitor may not see them. They have
// rendered by then, so the island and the section inside are registered.
func Guard(props any) Node {
	return <section><If when={props.show}>{children}</If></section>
}

func Page() Node {
	return <main>
		<Guard show={data.member}>
			<Tally name="member-button" label="MEMBER-label" start={1} />
			{later("MEMBER-section")}
		</Guard>
		<Tally name="public-button" label="Public" start={7} />
		{later("PUBLIC-section")}
	</main>
}
