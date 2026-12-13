package main

import "m31labs.dev/gosx/signal"

// Counter is the island you edit to see hot-swap in action.
//
// Run `gosx dev` in this directory, open the page, bump the count a few times,
// then change something below such as the label text or the step size and
// save. `gosx dev` recompiles just this island, ships the fresh bytecode over
// the dev socket, and the running island swaps in place. The counter keeps
// its value without reloading the page.
//
// Try each of these edits and watch the live island update without a refresh
//   - change "count is" to "clicks" for a static text swap
//   - change step(1) to step(5) and step(-1) to step(-5) for a handler swap
//   - add a class to the <div> for an attribute swap
//
// Counter is declared with the strict `component` syntax rather than the
// legacy `func Name(...) Node` style. Lowering, `gosx check`, server
// rendering, and client hydration all treat a strict island exactly like a
// legacy one and the hot-swap flow above still works unchanged.
//
//gosx:island
component Counter() {
	count := signal.New(0)
	step := func(delta int) func() {
		return func() { count.Set(count.Get() + delta) }
	}
	return <div class="counter">
		<button class="counter-btn" onClick={step(-1)}>-</button>
		<span class="counter-label">
			count is
			{count.Get()}
		</span>
		<button class="counter-btn" onClick={step(1)}>+</button>
	</div>
}
