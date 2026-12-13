package app

import "m31labs.dev/gosx/signal"

// Roster patches rows inside two tables: one with thead and tfoot beside the
// rows, one made only of keyed rows.
//
//gosx:island
func Roster() Node {
	names := signal.New([]string{"ada", "bo", "cy"})
	selected := signal.New("")
	add := func(name string) func() { return func() { names.Set(append(names.Get(), name)) } }
	remove := func() { names.Set([]string{"ada", "cy"}) }
	reorder := func() { names.Set([]string{"cy", "ada", "bo"}) }
	return <section id="roster">
		<button id="roster-add" onClick={add("di")}>Add di</button>
		<button id="roster-add-eve" onClick={add("eve")}>Add eve</button>
		<button id="roster-remove" onClick={remove}>Remove</button>
		<button id="roster-reorder" onClick={reorder}>Reorder</button>
		<button id="roster-clear" onClick={func() { names.Set([]string{}) }}>Clear</button>
		<p id="roster-selected">{selected.Get()}</p>
		<table id="full">
			<thead><tr><th>name</th></tr></thead>
			<Each of={names.Get()} as="name"><tr class="row" key={name}><td>{name}</td></tr></Each>
			<tfoot><tr><td>{len(names.Get())} names</td></tr></tfoot>
		</table>
		<table id="bare">
			<Each of={names.Get()} as="name">
				<tr class="row" key={name}>
					<td>
						<button aria-current={selected.Get() == name ? "true" : nil} onClick={func() { selected.Set(name) }}>{name}</button>
					</td>
				</tr>
			</Each>
		</table>
		<ol id="unkeyed">
			<Each of={names.Get()} as="name">
				<li data-name={name}>{name}</li>
			</Each>
		</ol>
		<p id="roster-count">{len(names.Get())}</p>
		<p id="roster-marks">Rows:<Each of={names.Get()} as="name">+</Each>.</p>
	</section>
}
