package app

import "m31labs.dev/gosx/signal"

// Shell is in the page the server flushes first.
//
//gosx:island
func Shell() Node {
	count := signal.New(0)
	increment := func() { count.Set(count.Get() + 1) }
	return <div class="counter" id="shell-counter">
		<span id="shell-count">{count.Get()}</span>
		<button id="shell-inc" onClick={increment}>+</button>
	</div>
}

// Late is registered by a streamed block, after the page manifest has flushed.
//
//gosx:island
func Late() Node {
	count := signal.New(0)
	increment := func() { count.Set(count.Get() + 1) }
	return <div class="counter" id="late-counter">
		<span id="late-count">{count.Get()}</span>
		<button id="late-inc" onClick={increment}>+</button>
	</div>
}

func ShellBox() Node {
	return <section id="shell-box"><Shell /></section>
}

func LateBox() Node {
	return <section id="late-box"><Late /></section>
}
