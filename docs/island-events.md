# Island events

An island handler attribute (`onClick={save}`) binds a DOM event to a handler
in the island. The runtime handles the attributes in the table below, and the lowercase-tail
spellings it has always resolved (`onKeydown`, `onPointerdown`, `onDragstart`).
Any other `onX` attribute on an island element (`onMouseDown`, `onScroll`,
`onKey`) never fires. `gosx check` reports it as a warning with the source
position and, when one is close, a "did you mean" suggestion. The warning does
not fail the build.

The legacy `data-on-<event>` spelling accepts the same event types in
lowercase (`data-on-wheel`, `data-on-dblclick`).

## Binding a fixed choice to a button

Define a local factory function that produces a handler. Binding a call
to that function to an event is a separate step. At compile time the
factory must have one named parameter of type `string`, `bool`, `int`,
`int64` or `float64`, and its body must only return one `func()` literal.
The event binding calls the factory with a fixed argument, as in
`onClick={trim(0.5)}` for a numeric value, `onClick={setOpen(false)}` for
a bool value and `onClick={step(-1)}` for a negative integer. Arbitrary
computed arguments are not accepted. The island VM specializes a handler
once per distinct value, so calls of the same factory with equal values
share a handler, while signal reads still happen on click. A choice
that depends on the current row instead uses an inline handler inside
`Each`, which reads that row's `item` on each click. Fixed choices like
these do not need `data-gosx-event-value` or `eventData`.

```gsx
package app

import "m31labs.dev/gosx/signal"

//gosx:island
func ViewPicker() Node {
	selected := signal.New("Shore")
	others := signal.New([]string{"Cliff", "Harbor"})
	choose := func(view string) func() {
		return func() { selected.Set(view) }
	}

	return <div>
		<button onClick={choose("Shore")}>Shore</button>
		<button onClick={choose("Cove")}>Cove</button>
		<Each of={others.Get()} as="item">
			<button onClick={func() { selected.Set(item) }}>{item}</button>
		</Each>
		<p>{selected.Get()}</p>
	</div>
}
```

## Events

| Attribute | DOM event | Payload fields | Keyboard path |
|---|---|---|---|
| `onClick` | `click` | pointer position, `button`, `buttons` | Enter or Space on a button |
| `onInput`, `onChange` | `input`, `change` | `value`, `checked`, `selectedIndex` | native |
| `onSubmit` | `submit` | | Enter in a form field |
| `onKeyDown`, `onKeyUp` | `keydown`, `keyup` | `key`, `code`, modifiers, `repeat`, `timeStamp` | native |
| `onFocus`, `onBlur` | `focus`, `blur` | | Tab |
| `onDragStart`, `onDragEnd`, `onDragOver`, `onDragLeave`, `onDrop` | `drag*`, `drop` | pointer position, `eventData` | pair with `onKeyDown` move commands |
| `onPointerDown`, `onPointerMove`, `onPointerUp`, `onPointerCancel` | `pointer*` | `pointerID`, `pointerType`, `isPrimary`, pointer position, `offsetX`, `offsetY`, `pressure`, `width`, `height` | pair with `onKeyDown` (arrow keys) |
| `onWheel` | `wheel` | pointer position, `offsetX`, `offsetY`, `deltaX`, `deltaY`, `deltaMode` | pair with `onKeyDown` (`+`, `-`) |
| `onDblClick` | `dblclick` | pointer position, `offsetX`, `offsetY`, `button` | pair with `onKeyDown` (Backspace or Delete resets) |
| `onContextMenu` | `contextmenu` | pointer position, `offsetX`, `offsetY`, `button` | the browser also fires it from the ContextMenu key and Shift+F10 |
| `onLostPointerCapture` | `lostpointercapture` | `pointerID`, pointer position, `offsetX`, `offsetY` | none needed |
| `onDocumentKeyDown`, `onDocumentKeyUp` | `keydown`, `keyup` on `document` | as `onKeyDown` | native |
| `onWindowResize` | `resize` on `window` | `width`, `height` | none needed |

Every gesture needs a keyboard path. A handler that only reacts to the wheel,
a double-click or a drag leaves keyboard users without the feature, so add an
`onKeyDown` handler beside it.

## Payload fields

| Field | VM type | Meaning |
|---|---|---|
| `clientX`, `clientY` | float | viewport coordinates |
| `offsetX`, `offsetY` | float | `clientX` and `clientY` minus the top-left of the handler element's `getBoundingClientRect()`. The origin is the border box edge, so the border counts. CSS transforms are not undone: under a rotation or scale the values are in viewport pixels, not in the element's own space. |
| `elementWidth`, `elementHeight` | float | the handler element's `getBoundingClientRect()` width and height, so a handler can compute `offsetX / elementWidth`. Pointer events already use `width` and `height` for the contact size, so these have their own names. |
| `deltaX`, `deltaY` | float | wheel deltas |
| `deltaMode` | int | 0 pixels, 1 lines, 2 pages |
| `pointerID`, `button`, `buttons`, `selectedIndex` | int | |

The runtime omits zero-valued numeric fields, so a missing field reads as zero.

## Pointer capture

`browser.CapturePointer(pointerID)` routes later pointer events for that
pointer to the element that owns the handler. `browser.ReleasePointer(pointerID)`
undoes it. Call `CapturePointer` from `onPointerDown`: browsers honour the
request only while that event dispatches. Outside a dispatch, or when the
browser refuses, both calls return false. Each call takes one argument and an
optional leading boolean guard. Capture ends as the Pointer Events
specification defines: after `pointerup` or `pointercancel`, on `ReleasePointer`,
or when the element leaves the document. The island then receives
`onLostPointerCapture`. Disposing an island does not release a capture early.

```gsx
package fader

import "m31labs.dev/gosx/signal"

type FaderProps struct {
	Initial float64
}

//gosx:island
func Fader(props FaderProps) Node {
	value := signal.New(props.Initial)
	grab := func() { browser.CapturePointer(pointerID) }
	drag := func() { value.Set(offsetY / elementHeight) }
	drop := func() { browser.ReleasePointer(pointerID) }
	nudge := func() { value.Set(value.Get() + 0.01) }

	return <div tabIndex="0" onPointerDown={grab} onPointerMove={drag}
		onPointerUp={drop} onLostPointerCapture={drop} onKeyDown={nudge}>
		{value.Get()}
	</div>
}
```

Inside a handler, payload fields are bare names (`pointerID`, `offsetY`). A
signal, prop or handler with the same name shadows the field. Strict
`component` syntax does not accept bare event fields, so use the `func` form
for handlers that read them. `ir/island_docs_test.go` compiles this example.

## Wheel and scrolling

The runtime registers `wheel` listeners as non-passive, so a handler can call
`browser.PreventDefault()` to stop the page from scrolling. Prevent the default
only for a handler that uses the wheel, because a non-passive listener can slow
scrolling.

Islands built without event metadata (older build output) work differently. If
the island has a wheel handler when it hydrates, the listener is non-passive as
above. If it has none, the listener is passive: a wheel handler added later
still fires, but `browser.PreventDefault()` cannot block scrolling (the browser
ignores it and logs a console warning). Rebuilding with the current `gosx`
emits event metadata and gives full wheel support.
