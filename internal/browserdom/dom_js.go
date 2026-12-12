//go:build js && wasm

package browserdom

import (
	"syscall/js"

	"m31labs.dev/gosx/client/jsutil"
)

// Element is an opaque DOM node. Its zero value represents a missing element.
// Keep the handle inline: reading an event target or query result allocates no wrapper.
type Element struct{ value js.Value }
type Document struct{ value js.Value }
type WindowTarget struct{ value js.Value }
type MediaQuery struct{ value js.Value }
type Elements struct{ value js.Value }
type Style struct{ value js.Value }
type Classes struct{ value js.Value }
type Dataset struct{ value js.Value }

// Event reads native fields lazily; it performs no JSON or snapshot allocation.
// current is the element the listener is attached to, which the browser passes
// as this. A listener that runs after its event was delivered (see Listener)
// cannot read it from the event, whose currentTarget is null by then.
type Event struct{ value, current js.Value }

// Listener owns one callback and removes it before releasing its Go function.
//
// The callback is a jsutil.Callback. When the event comes from the page, the
// browser runs it inside its own dispatch, so PreventDefault and
// StopPropagation work. When Go starts the dispatch (Dispatch, Focus, Blur,
// Click, CheckValidity, ReportValidity, Remove, SetText and ReplaceMarkup, and
// the package functions DispatchResize, DispatchError and Navigate of
// client/browser), the browser would run the callback inside that call from Go
// into JavaScript, where Go's js/wasm runtime can fail. The callback then runs
// after the browser has delivered the event to all its listeners, and before
// the Go call returns. PreventDefault, StopPropagation and
// StopImmediatePropagation are too late to change that dispatch.
//
// This holds for every event that the browser or page code raises while Go is
// inside such a call, not only for the event that Go dispatches. The Go listener
// cannot cancel the default action of such an event: Click on a submit button
// submits its form, whatever a Go submit listener does, and ReportValidity
// reports the problem to the user, whatever a Go invalid listener does. Two
// more results follow:
//
//   - When the target is inside a shadow tree, Event.Target and
//     Event.RelatedTarget may not name what they named during the dispatch. If
//     the event's path ended inside a shadow tree, that is, the event never
//     reached the document, the browser clears both after the dispatch, and a
//     cleared one is an invalid Element. That is the case for an event that is
//     not composed, such as every event that Dispatch creates, and for a focus
//     change between two elements of the same shadow tree (also between a
//     shadow tree and one nested in it).
//     Otherwise the browser leaves them as seen from the document: Target names
//     the outermost shadow host, and RelatedTarget names the related element,
//     or its outermost shadow host if it is inside a shadow tree.
//     Event.CurrentTarget is not affected.
//   - A blur or focusout listener that a removal triggers runs after the
//     removal. In Chrome for Testing 156, a page listener of the same event ran
//     before it and saw the element in the document; the Go listener sees an
//     element that is out of the document (Connected reports false), with its
//     state intact, such as the value of a text field. Parent is invalid only
//     if the removed node is the element itself. Firefox 146 and WebKit 26 fire
//     no blur or focusout on a removal, so no Go listener runs there.
type Listener struct {
	target   js.Value
	event    string
	callback *jsutil.Callback
	capture  bool
	disposed bool
}

// FromJS is internal framework interop, unavailable to importing applications.
func FromJS(v js.Value) Element {
	if !v.Truthy() {
		return Element{}
	}
	return Element{value: v}
}
func CurrentDocument() Document          { return Document{js.Global().Get("document")} }
func Window() WindowTarget               { return WindowTarget{js.Global()} }
func MatchMedia(query string) MediaQuery { return MediaQuery{js.Global().Call("matchMedia", query)} }
func (e Element) Valid() bool            { return e.value.Truthy() }
func (e Element) Equal(other Element) bool {
	if !e.Valid() || !other.Valid() {
		return e.Valid() == other.Valid()
	}
	return e.value.Equal(other.value)
}
func (e Element) Query(selector string) Element {
	if !e.Valid() {
		return Element{}
	}
	return FromJS(e.value.Call("querySelector", selector))
}
func (e Element) QueryAll(selector string) Elements {
	if !e.Valid() {
		return Elements{}
	}
	return Elements{e.value.Call("querySelectorAll", selector)}
}
func (e Element) Closest(selector string) Element {
	if !e.Valid() || e.value.Get("closest").Type() != js.TypeFunction {
		return Element{}
	}
	return FromJS(e.value.Call("closest", selector))
}
func (e Element) Attr(name string) string {
	if !e.Valid() {
		return ""
	}
	v := e.value.Call("getAttribute", name)
	if v.Type() != js.TypeString {
		return ""
	}
	return v.String()
}

// SetAttr sets an attribute. Setting "hidden" on the focused element makes
// Chrome for Testing 156 fire blur and focusout inside the call, and a Go
// listener of those events runs inside it (see SetHidden's caveat in package
// browser). Call Blur first.
func (e Element) SetAttr(name, value string) {
	if e.Valid() {
		e.value.Call("setAttribute", name, value)
	}
}
func (e Element) HasAttr(name string) bool {
	return e.Valid() && e.value.Call("hasAttribute", name).Bool()
}
func (e Element) RemoveAttr(name string) {
	if e.Valid() {
		e.value.Call("removeAttribute", name)
	}
}
func (e Element) Classes() Classes {
	if !e.Valid() {
		return Classes{}
	}
	return Classes{e.value.Get("classList")}
}
func (e Element) Style() Style {
	if !e.Valid() {
		return Style{}
	}
	return Style{e.value.Get("style")}
}
func (e Element) Dataset() Dataset {
	if !e.Valid() {
		return Dataset{}
	}
	return Dataset{e.value.Get("dataset")}
}
func (e Element) Parent() Element {
	if !e.Valid() {
		return Element{}
	}
	return FromJS(e.value.Get("parentElement"))
}
func (e Element) Append(children ...Element) {
	if !e.Valid() {
		return
	}
	for _, child := range children {
		if child.Valid() {
			e.value.Call("appendChild", child.value)
		}
	}
}
func (e Element) InsertBefore(child, before Element) {
	if e.Valid() && child.Valid() {
		v := js.Null()
		if before.Valid() {
			v = before.value
		}
		e.value.Call("insertBefore", child.value, v)
	}
}

// Reflect and the names of the two properties that SetText and ReplaceMarkup
// write. They are made once. Looking up Reflect and converting the name on every
// call made a write about three times slower than js.Value.Set in a Node
// benchmark; with them made once it is 1.1 to 1.6 times slower.
var (
	reflectObject   = js.Global().Get("Reflect")
	textContentName = js.ValueOf("textContent")
	innerHTMLName   = js.ValueOf("innerHTML")
)

// setProperty writes target[name] = value through jsutil.Call. js.Value.Set does
// the same Reflect.set, but jsutil.Call cannot wrap it, and a write can make the
// browser run listeners before it returns: it fires blur and focusout when it
// removes the node that has focus (measured in Chrome for Testing 156).
func setProperty(target, name js.Value, value any) {
	jsutil.Call(reflectObject, "set", target, name, value)
}

// ReplaceMarkup replaces the element's children with the parsed markup. It
// removes the old children. When one of them has focus, Chrome for Testing 156
// runs the blur and focusout listeners before ReplaceMarkup returns. Go
// listeners run after the browser has delivered the events, and before
// ReplaceMarkup returns (see Listener); they run after the removal.
func (e Element) ReplaceMarkup(markup Markup) {
	if e.Valid() {
		setProperty(e.value, innerHTMLName, string(markup))
	}
}
func (e Element) AppendMarkup(markup Markup) {
	if e.Valid() {
		e.value.Call("insertAdjacentHTML", "beforeend", string(markup))
	}
}
func (e Element) Rect() Rect {
	if !e.Valid() {
		return Rect{}
	}
	v := e.value.Call("getBoundingClientRect")
	left, top, width, height := v.Get("left").Float(), v.Get("top").Float(), v.Get("width").Float(), v.Get("height").Float()
	return Rect{Left: left, Top: top, Right: left + width, Bottom: top + height, Width: width, Height: height}
}
func (e Element) ClientRectCount() int {
	if !e.Valid() {
		return 0
	}
	return e.value.Call("getClientRects").Length()
}
func (e Element) HasPointerCapture(id int) bool {
	return e.Valid() && e.value.Call("hasPointerCapture", id).Bool()
}
func (e Element) SetPointerCapture(id int) {
	if e.Valid() {
		e.value.Call("setPointerCapture", id)
	}
}
func (e Element) ReleasePointerCapture(id int) {
	if e.Valid() {
		e.value.Call("releasePointerCapture", id)
	}
}

// RequestPointerLock asks the browser to lock the pointer to the element and
// hide it, so that mouse movement arrives as distances with no edge to stop
// at. Call it from a listener of the player's click or key press: the browser
// refuses a request made at any other time. It returns at once. The answer
// arrives later as a "pointerlockchange" or "pointerlockerror" event on the
// document, and Document.PointerLockElement then names the element that holds
// the lock.
//
// A refused request is not an error to handle here. A frame without the
// pointer-lock permission, a second request made too soon after the player
// pressed Escape, and a browser without the feature all leave the pointer free,
// and the call neither panics nor leaves an unhandled promise rejection on the
// page.
func (e Element) RequestPointerLock() {
	if !e.Valid() || e.value.Get("requestPointerLock").Type() != js.TypeFunction {
		return
	}
	// Older browsers throw where newer ones reject the promise they return.
	defer func() { _ = recover() }()
	answer := jsutil.Call(e.value, "requestPointerLock")
	if answer.Type() == js.TypeObject && answer.Get("catch").Type() == js.TypeFunction {
		answer.Call("catch", ignoreRejection())
	}
}

var ignored js.Func

// ignoreRejection returns the one function that swallows a refused request. It
// lives as long as the program, so a late rejection always has a handler.
func ignoreRejection() js.Func {
	if ignored.IsUndefined() {
		ignored = js.FuncOf(func(js.Value, []js.Value) any { return nil })
	}
	return ignored
}

// PointerLockElement returns the element that holds the pointer lock, or the
// zero Element when the pointer is free.
func (d Document) PointerLockElement() Element {
	if !d.value.Truthy() {
		return Element{}
	}
	return FromJS(d.value.Get("pointerLockElement"))
}

// ExitPointerLock gives the pointer back to the player.
func (d Document) ExitPointerLock() {
	if d.value.Truthy() && d.value.Get("exitPointerLock").Type() == js.TypeFunction {
		jsutil.Call(d.value, "exitPointerLock")
	}
}
func (e Element) On(name string, fn func(Event), options ...ListenerOptions) *Listener {
	if !e.Valid() {
		return &Listener{disposed: true}
	}
	return listen(e.value, name, fn, options)
}
func (d Document) On(name string, fn func(Event), options ...ListenerOptions) *Listener {
	return listen(d.value, name, fn, options)
}
func (w WindowTarget) On(name string, fn func(Event), options ...ListenerOptions) *Listener {
	return listen(w.value, name, fn, options)
}
func (m MediaQuery) On(name string, fn func(Event), options ...ListenerOptions) *Listener {
	return listen(m.value, name, fn, options)
}
func (m MediaQuery) Matches() bool { return m.value.Truthy() && m.value.Get("matches").Bool() }
func listen(target js.Value, name string, fn func(Event), options []ListenerOptions) *Listener {
	l := &Listener{target: target, event: name}
	if !target.Truthy() || fn == nil {
		l.disposed = true
		return l
	}
	o := ListenerOptions{}
	if len(options) > 0 {
		o = options[0]
	}
	l.capture = o.Capture
	l.callback = jsutil.NewCallback(func(this js.Value, args []js.Value) {
		if !l.disposed && len(args) > 0 {
			fn(Event{value: args[0], current: this})
			if o.Once {
				l.Dispose()
			}
		}
	})
	if o.Passive || o.Once {
		target.Call("addEventListener", name, l.callback.Value(), map[string]any{"capture": o.Capture, "passive": o.Passive, "once": o.Once})
	} else {
		target.Call("addEventListener", name, l.callback.Value(), o.Capture)
	}
	return l
}
func (l *Listener) Dispose() {
	if l == nil || l.disposed {
		return
	}
	l.disposed = true
	l.target.Call("removeEventListener", l.event, l.callback.Value(), l.capture)
	l.callback.Release()
}
func (e Elements) Len() int {
	if !e.value.Truthy() {
		return 0
	}
	return e.value.Length()
}
func (e Elements) At(index int) Element {
	if index < 0 || index >= e.Len() {
		return Element{}
	}
	return FromJS(e.value.Index(index))
}
func (d Document) ByID(id string) Element { return FromJS(d.value.Call("getElementById", id)) }
func (d Document) Query(selector string) Element {
	return FromJS(d.value.Call("querySelector", selector))
}
func (d Document) QueryAll(selector string) Elements {
	return Elements{d.value.Call("querySelectorAll", selector)}
}
func (d Document) Create(tag string) Element { return FromJS(d.value.Call("createElement", tag)) }

// InstantiateTemplate returns a detached deep copy of the single element root
// in an authored HTML template. Missing IDs, non-templates and templates with
// zero or multiple element roots return an invalid Element. Top-level text and
// comments are ignored; text within the root is preserved. The copy belongs to
// this document and is inserted only when the caller appends it.
func (d Document) InstantiateTemplate(id string) Element {
	if !d.value.Truthy() {
		return Element{}
	}
	template := d.value.Call("getElementById", id)
	if !template.Truthy() || template.Get("localName").String() != "template" ||
		template.Get("namespaceURI").String() != "http://www.w3.org/1999/xhtml" {
		return Element{}
	}
	content := template.Get("content")
	if !content.Truthy() || content.Get("childElementCount").Int() != 1 {
		return Element{}
	}
	return FromJS(d.value.Call("importNode", content.Get("firstElementChild"), true))
}

func (d Document) HasFocus() bool        { return d.value.Call("hasFocus").Bool() }
func (d Document) SetTitle(title string) { d.value.Set("title", title) }
func (d Document) ReadyState() string    { return d.value.Get("readyState").String() }
func (d Document) Hidden() bool          { return d.value.Get("hidden").Bool() }
func (s Style) Set(name, value string) {
	if !s.value.Truthy() {
		return
	}
	if len(name) > 1 && name[:2] == "--" {
		s.value.Call("setProperty", name, value)
	} else {
		s.value.Set(name, value)
	}
}
func (s Style) Get(name string) string {
	if !s.value.Truthy() {
		return ""
	}
	if len(name) > 1 && name[:2] == "--" {
		return s.value.Call("getPropertyValue", name).String()
	}
	return s.value.Get(name).String()
}
func (s Style) Remove(name string) {
	if s.value.Truthy() {
		s.value.Call("removeProperty", name)
	}
}
func (c Classes) Add(names ...string) {
	if c.value.Truthy() {
		for _, name := range names {
			c.value.Call("add", name)
		}
	}
}
func (c Classes) Remove(names ...string) {
	if c.value.Truthy() {
		for _, name := range names {
			c.value.Call("remove", name)
		}
	}
}
func (c Classes) Toggle(name string, force ...bool) bool {
	if !c.value.Truthy() {
		return false
	}
	if len(force) > 0 {
		return c.value.Call("toggle", name, force[0]).Bool()
	}
	return c.value.Call("toggle", name).Bool()
}
func (c Classes) Contains(name string) bool {
	return c.value.Truthy() && c.value.Call("contains", name).Bool()
}
func (d Dataset) Set(name, value string) {
	if d.value.Truthy() {
		d.value.Set(name, value)
	}
}
func (d Dataset) Get(name string) string {
	if !d.value.Truthy() {
		return ""
	}
	v := d.value.Get(name)
	if v.Type() != js.TypeString {
		return ""
	}
	return v.String()
}
func (e Event) Target() Element { return FromJS(e.value.Get("target")) }

// CurrentTarget is the element the listener is attached to, also for a listener
// that runs after the browser has finished delivering the event.
func (e Event) CurrentTarget() Element {
	if e.current.Truthy() {
		return FromJS(e.current)
	}
	return FromJS(e.value.Get("currentTarget"))
}
func (e Event) RelatedTarget() Element    { return FromJS(e.value.Get("relatedTarget")) }
func (e Event) PreventDefault()           { e.value.Call("preventDefault") }
func (e Event) StopPropagation()          { e.value.Call("stopPropagation") }
func (e Event) StopImmediatePropagation() { e.value.Call("stopImmediatePropagation") }

// DetailRevision is the revision carried by framework command-applied events.
func (e Event) DetailRevision() uint64 {
	v := e.value.Get("detail")
	if !v.Truthy() {
		return 0
	}
	r := v.Get("revision")
	if r.Type() != js.TypeNumber {
		return 0
	}
	return uint64(r.Float())
}
func (e Element) ID() string {
	if !e.Valid() {
		return ""
	}
	return e.value.Get("id").String()
}
func (e Element) TagName() string {
	if !e.Valid() {
		return ""
	}
	return e.value.Get("tagName").String()
}
func (e Element) Text() string {
	if !e.Valid() {
		return ""
	}
	return e.value.Get("textContent").String()
}
func (e Element) Value() string {
	if !e.Valid() {
		return ""
	}
	return e.value.Get("value").String()
}
func (e Element) ClassName() string {
	if !e.Valid() {
		return ""
	}
	return e.value.Get("className").String()
}

// SetText replaces the element's children with one text node. It removes the old
// children. When one of them has focus, Chrome for Testing 156 runs the blur and
// focusout listeners before SetText returns. Go listeners run after the browser
// has delivered the events, and before SetText returns (see Listener); they run
// after the removal.
func (e Element) SetText(value string) {
	if e.Valid() {
		setProperty(e.value, textContentName, value)
	}
}
func (e Element) SetValue(value string) {
	if e.Valid() {
		e.value.Set("value", value)
	}
}
func (e Element) SetClassName(value string) {
	if e.Valid() {
		e.value.Set("className", value)
	}
}
func (e Element) Hidden() bool { return e.Valid() && e.value.Get("hidden").Truthy() }
func (e Element) SetHidden(value bool) {
	if e.Valid() {
		e.value.Set("hidden", value)
	}
}
func (e Element) Checked() bool { return e.Valid() && e.value.Get("checked").Truthy() }
func (e Element) SetChecked(value bool) {
	if e.Valid() {
		e.value.Set("checked", value)
	}
}
func (e Element) Disabled() bool { return e.Valid() && e.value.Get("disabled").Truthy() }
func (e Element) SetDisabled(value bool) {
	if e.Valid() {
		e.value.Set("disabled", value)
	}
}
func (e Element) Connected() bool { return e.Valid() && e.value.Get("isConnected").Truthy() }
func (e Element) Open() bool      { return e.Valid() && e.value.Get("open").Truthy() }
func (e Element) SetOpen(value bool) {
	if e.Valid() {
		e.value.Set("open", value)
	}
}

// ShowModal opens a dialog element as a modal dialog: the browser draws its
// backdrop, keeps focus inside it and closes it on Escape. It does nothing on an
// element that is not a dialog, and on a dialog that is already open (the
// browser would throw). The browser moves focus into the dialog before ShowModal
// returns; Go focus listeners run after that, and before ShowModal returns (see
// Listener).
func (e Element) ShowModal() {
	if e.Valid() && e.value.Get("showModal").Type() == js.TypeFunction && !e.value.Get("open").Truthy() {
		jsutil.Call(e.value, "showModal")
	}
}

// CloseDialog closes an open dialog element. The browser queues the dialog's
// close event, so close listeners run after CloseDialog has returned. It does
// nothing on an element that is not a dialog, and on a closed dialog.
func (e Element) CloseDialog() {
	if e.Valid() && e.value.Get("close").Type() == js.TypeFunction && e.value.Get("open").Truthy() {
		jsutil.Call(e.value, "close")
	}
}

// Focus focuses the element. The browser runs the focus and focusin listeners
// before Focus returns. Go listeners run after the browser has delivered the
// events, and before Focus returns (see Listener).
func (e Element) Focus() {
	if e.Valid() {
		jsutil.Call(e.value, "focus")
	}
}

// FocusWith focuses the element as Focus does, with options.
func (e Element) FocusWith(options FocusOptions) {
	if !e.Valid() {
		return
	}
	init := js.Global().Get("Object").New()
	init.Set("preventScroll", options.PreventScroll)
	jsutil.Call(e.value, "focus", init)
}

// Click clicks the element. The browser runs the click listeners before Click
// returns. Go listeners run after the browser has delivered the event, and
// before Click returns (see Listener); they are too late to cancel the click's
// default action.
func (e Element) Click() {
	if e.Valid() {
		jsutil.Call(e.value, "click")
	}
}

// Remove removes the element from its parent. When the element or one of its
// descendants has focus, Chrome for Testing 156 runs the blur and focusout
// listeners before Remove returns. Go listeners run after the browser has
// delivered the events, and before Remove returns (see Listener); they run after
// the removal.
func (e Element) Remove() {
	if e.Valid() {
		jsutil.Call(e.value, "remove")
	}
}

// Blur removes focus from the element. The browser runs the blur and focusout
// listeners before Blur returns. Go listeners run after the browser has
// delivered the events, and before Blur returns (see Listener).
func (e Element) Blur() {
	if e.Valid() {
		jsutil.Call(e.value, "blur")
	}
}
func (d Document) Body() Element          { return FromJS(d.value.Get("body")) }
func (d Document) Head() Element          { return FromJS(d.value.Get("head")) }
func (d Document) Root() Element          { return FromJS(d.value.Get("documentElement")) }
func (d Document) ActiveElement() Element { return FromJS(d.value.Get("activeElement")) }
func (e Event) Key() string {
	v := e.value.Get("key")
	if v.Type() != js.TypeString {
		return ""
	}
	return v.String()
}
func (e Event) Code() string {
	v := e.value.Get("code")
	if v.Type() != js.TypeString {
		return ""
	}
	return v.String()
}
func (e Event) Type() string {
	v := e.value.Get("type")
	if v.Type() != js.TypeString {
		return ""
	}
	return v.String()
}
func (e Event) PointerType() string {
	v := e.value.Get("pointerType")
	if v.Type() != js.TypeString {
		return ""
	}
	return v.String()
}
func (e Event) Repeat() bool   { return e.value.Get("repeat").Truthy() }
func (e Event) ShiftKey() bool { return e.value.Get("shiftKey").Truthy() }
func (e Event) CtrlKey() bool  { return e.value.Get("ctrlKey").Truthy() }
func (e Event) AltKey() bool   { return e.value.Get("altKey").Truthy() }
func (e Event) MetaKey() bool  { return e.value.Get("metaKey").Truthy() }
func (e Event) Matches() bool  { return e.value.Get("matches").Truthy() }
func (e Event) ClientX() float64 {
	v := e.value.Get("clientX")
	if v.Type() != js.TypeNumber {
		return 0
	}
	return v.Float()
}
func (e Event) ClientY() float64 {
	v := e.value.Get("clientY")
	if v.Type() != js.TypeNumber {
		return 0
	}
	return v.Float()
}
func (e Event) PageX() float64 {
	v := e.value.Get("pageX")
	if v.Type() != js.TypeNumber {
		return 0
	}
	return v.Float()
}
func (e Event) PageY() float64 {
	v := e.value.Get("pageY")
	if v.Type() != js.TypeNumber {
		return 0
	}
	return v.Float()
}
func (e Event) Pressure() float64 {
	v := e.value.Get("pressure")
	if v.Type() != js.TypeNumber {
		return 0
	}
	return v.Float()
}
func (e Event) TimeStamp() float64 {
	v := e.value.Get("timeStamp")
	if v.Type() != js.TypeNumber {
		return 0
	}
	return v.Float()
}
func (e Event) DeltaX() float64 {
	v := e.value.Get("deltaX")
	if v.Type() != js.TypeNumber {
		return 0
	}
	return v.Float()
}
func (e Event) DeltaY() float64 {
	v := e.value.Get("deltaY")
	if v.Type() != js.TypeNumber {
		return 0
	}
	return v.Float()
}
func (e Event) PointerID() int {
	v := e.value.Get("pointerId")
	if v.Type() != js.TypeNumber {
		return 0
	}
	return v.Int()
}
func (e Event) Button() int {
	v := e.value.Get("button")
	if v.Type() != js.TypeNumber {
		return 0
	}
	return v.Int()
}
func (e Event) Buttons() int {
	v := e.value.Get("buttons")
	if v.Type() != js.TypeNumber {
		return 0
	}
	return v.Int()
}

// Value is internal framework interop; applications cannot import this package.
func Value(e Element) js.Value {
	if !e.Valid() {
		return js.Null()
	}
	return e.value
}
func FromEventJS(value js.Value) Event { return Event{value: value} }

// Listen is internal framework interop for platform-owned event targets.
func Listen(target js.Value, event string, fn func(Event), opts ...ListenerOptions) *Listener {
	return listen(target, event, fn, opts)
}
func (d Document) CreateText(text string) Element {
	return FromJS(d.value.Call("createTextNode", text))
}

// CheckValidity reports whether the element satisfies its constraints. The
// browser fires invalid on each invalid control before CheckValidity returns. Go
// listeners run after the browser has delivered the events, and before
// CheckValidity returns (see Listener).
func (e Element) CheckValidity() bool {
	return e.Valid() && jsutil.Call(e.value, "checkValidity").Bool()
}

// ReportValidity is CheckValidity that also reports each problem to the user.
// The browser fires invalid on each invalid control, and then focuses the first
// one, before ReportValidity returns. Go listeners run after the browser has
// delivered the events, and before ReportValidity returns (see Listener); they
// cannot stop the report, because the browser decided it when it delivered the
// invalid events.
func (e Element) ReportValidity() bool {
	return e.Valid() && jsutil.Call(e.value, "reportValidity").Bool()
}
func (e Element) ChildElementCount() int {
	if !e.Valid() {
		return 0
	}
	return e.value.Get("childElementCount").Int()
}
func (e Event) Trusted() bool { return e.value.Get("isTrusted").Truthy() }

// DataString returns only string-valued message data, ignoring other payloads.
func (e Event) DataString() string {
	v := e.value.Get("data")
	if v.Type() != js.TypeString {
		return ""
	}
	return v.String()
}

// OffsetWidth measures layout; reading it can intentionally commit pending style changes.
func (e Element) OffsetWidth() int {
	if !e.Valid() {
		return 0
	}
	return e.value.Get("offsetWidth").Int()
}
func (e Element) Contains(other Element) bool {
	return e.Valid() && other.Valid() && e.value.Call("contains", other.value).Bool()
}
func (e Element) SetSelectionRange(start, end int) {
	if e.Valid() {
		e.value.Call("setSelectionRange", start, end)
	}
}
func (e Element) ScrollNearest() {
	if e.Valid() {
		e.value.Call("scrollIntoView", map[string]any{"block": "nearest"})
	}
}

// ScrollTop is how far the element's content is scrolled up, in CSS pixels.
func (e Element) ScrollTop() float64 {
	if !e.Valid() {
		return 0
	}
	return e.value.Get("scrollTop").Float()
}

// SetScrollTop scrolls the element's content to top CSS pixels. The browser
// clamps it to the scrollable range.
func (e Element) SetScrollTop(top float64) {
	if e.Valid() {
		e.value.Set("scrollTop", top)
	}
}

// ScrollRange is how far the element's content can scroll: its scroll height
// less its client height, never below 0. Reading it measures layout.
func (e Element) ScrollRange() float64 {
	if !e.Valid() {
		return 0
	}
	return max(0, e.value.Get("scrollHeight").Float()-e.value.Get("clientHeight").Float())
}

// OverflowY is the element's computed overflow-y ("auto", "scroll", "hidden",
// "visible", ...). Reading it measures style.
func (e Element) OverflowY() string {
	if !e.Valid() {
		return ""
	}
	style := js.Global().Call("getComputedStyle", e.value)
	if !style.Truthy() {
		return ""
	}
	return style.Get("overflowY").String()
}
func (e Element) OptionCount() int {
	if !e.Valid() {
		return 0
	}
	return e.value.Get("options").Length()
}
func (e Element) SelectedIndex() int {
	if !e.Valid() {
		return -1
	}
	return e.value.Get("selectedIndex").Int()
}
func (e Element) SetSelectedIndex(index int) {
	if e.Valid() {
		e.value.Set("selectedIndex", index)
	}
}
func (e Element) StepUp(steps int) {
	if e.Valid() {
		e.value.Call("stepUp", steps)
	}
}

// Dispatch dispatches a new event with the given name. The browser runs every
// listener before Dispatch returns. Go listeners run after the browser has
// delivered the event to all its listeners, in the order the browser called
// them, and before Dispatch returns (see Listener).
func (e Element) Dispatch(name string, bubbles bool) {
	if e.Valid() {
		event := js.Global().Get("Event").New(name, map[string]any{"bubbles": bubbles})
		jsutil.Call(e.value, "dispatchEvent", event)
	}
}
