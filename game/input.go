package game

import (
	"encoding/json"
	"strings"
)

// EventKind identifies one input event shape.
type EventKind string

const (
	EventActionDown  EventKind = "action:down"
	EventActionUp    EventKind = "action:up"
	EventActionValue EventKind = "action:value"
	EventKeyDown     EventKind = "key:down"
	EventKeyUp       EventKind = "key:up"
	EventPointerMove EventKind = "pointer:move"
	EventPointerDown EventKind = "pointer:down"
	EventPointerUp   EventKind = "pointer:up"
	EventPointerLock EventKind = "pointer:lock"
	EventGamepad     EventKind = "gamepad"
	EventTouch       EventKind = "touch"
)

// InputEvent is the transport-neutral input record consumed by Input.
type InputEvent struct {
	Kind          EventKind       `json:"kind"`
	Action        string          `json:"action,omitempty"`
	Code          string          `json:"code,omitempty"`
	PlayerID      string          `json:"playerID,omitempty"`
	DeviceID      string          `json:"deviceID,omitempty"`
	Value         float64         `json:"value,omitempty"`
	X             float64         `json:"x,omitempty"`
	Y             float64         `json:"y,omitempty"`
	DX            float64         `json:"dx,omitempty"`
	DY            float64         `json:"dy,omitempty"`
	PointerLocked bool            `json:"pointerLocked,omitempty"`
	Data          json.RawMessage `json:"data,omitempty"`
}

// Binding maps a low-level input event onto an action name.
type Binding struct {
	Action string    `json:"action"`
	Kind   EventKind `json:"kind"`
	Code   string    `json:"code,omitempty"`
	Scale  float64   `json:"scale,omitempty"`
}

// Key maps a keyboard code/key onto an action.
func Key(action, code string) Binding {
	return Binding{Action: action, Kind: EventKeyDown, Code: code, Scale: 1}
}

// Button maps a gamepad button code onto an action.
func Button(action, code string) Binding {
	return Binding{Action: action, Kind: EventGamepad, Code: code, Scale: 1}
}

// Axis maps a gamepad analog axis code onto an action, scaled by scale. Zero
// scale normalizes to 1, matching Button and Key; pass -1 to invert an axis.
// Package game/gamepad emits axis codes "axis0".."axis3" for the four
// W3C-standard-mapping stick axes; a game may bind any subset of them.
func Axis(action, code string, scale float64) Binding {
	return Binding{Action: action, Kind: EventGamepad, Code: code, Scale: scale}
}

// PointerButton maps a pointer button code such as "Mouse0" onto an action.
func PointerButton(action, code string) Binding {
	return Binding{Action: action, Kind: EventPointerDown, Code: code, Scale: 1}
}

// ActionState is the per-frame state for one logical action.
type ActionState struct {
	Down     bool    `json:"down,omitempty"`
	Pressed  bool    `json:"pressed,omitempty"`
	Released bool    `json:"released,omitempty"`
	Value    float64 `json:"value,omitempty"`
	X        float64 `json:"x,omitempty"`
	Y        float64 `json:"y,omitempty"`
	Source   string  `json:"source,omitempty"`
	Sequence uint64  `json:"sequence,omitempty"`
}

type fixedEdgeState struct {
	pressed  bool
	released bool
}

// contribution is one physical source currently driving an action: a key, a
// pad button, a pointer button, or a direct action event. An action stays
// down while any contribution is active, so releasing one binding never
// drops an action another binding still holds.
type contribution struct {
	value  float64
	source string
	x, y   float64
	seq    uint64
}

// Input stores current action state plus the raw events delivered this frame.
type Input struct {
	bindings      []Binding
	actions       map[string]ActionState
	contribs      map[string]map[contribKey]contribution
	fixedEdges    map[string]fixedEdgeState
	inFixedStep   bool
	events        []InputEvent
	pointerX      float64
	pointerY      float64
	pointerDX     float64
	pointerDY     float64
	hasPointerPos bool
	pointerLocked bool
	sequence      uint64
	// normalized caches the normalized form of action names and key codes
	// that are not already normalized ("ArrowLeft" -> "arrowleft"), so Apply
	// does not allocate a lowercase copy for every event.
	normalized map[string]string
}

// maxNormalized bounds Input.normalized, so a stream of distinct codes cannot
// grow it without limit. Codes past the bound are normalized on every event.
const maxNormalized = 512

// NewInput creates an input mapper with optional bindings.
func NewInput(bindings ...Binding) *Input {
	in := &Input{
		actions: make(map[string]ActionState),
	}
	in.Bind(bindings...)
	return in
}

// Bind appends bindings to the input map.
func (in *Input) Bind(bindings ...Binding) {
	if in == nil {
		return
	}
	for _, binding := range bindings {
		binding.Action = normalizeAction(binding.Action)
		binding.Code = normalizeCode(binding.Code)
		if binding.Action == "" {
			continue
		}
		if binding.Scale == 0 {
			binding.Scale = 1
		}
		in.bindings = append(in.bindings, binding)
	}
}

// Apply records an input event and updates mapped action state.
func (in *Input) Apply(event InputEvent) {
	if in == nil {
		return
	}
	event.Action = in.normalize(event.Action)
	event.Code = in.normalize(event.Code)
	in.sequence++
	in.events = append(in.events, event)
	switch event.Kind {
	case EventPointerLock:
		in.pointerLocked = event.PointerLocked || event.Value != 0
		in.hasPointerPos = false
	case EventPointerMove:
		if event.DX != 0 || event.DY != 0 {
			in.pointerDX += event.DX
			in.pointerDY += event.DY
		} else if !in.pointerLocked && in.hasPointerPos {
			in.pointerDX += event.X - in.pointerX
			in.pointerDY += event.Y - in.pointerY
		}
		in.pointerX = event.X
		in.pointerY = event.Y
		in.hasPointerPos = true
	case EventPointerDown, EventPointerUp, EventTouch:
		if event.DX != 0 || event.DY != 0 {
			in.pointerDX += event.DX
			in.pointerDY += event.DY
		}
		in.pointerX = event.X
		in.pointerY = event.Y
		in.hasPointerPos = true
	}
	if event.Action != "" {
		switch event.Kind {
		case EventActionUp:
			in.trigger(event.Action, false, 0, event)
		case EventActionValue:
			in.value(event.Action, event.Value, event)
		default:
			value := event.Value
			if value == 0 {
				value = 1
			}
			in.trigger(event.Action, true, value, event)
		}
	}
	for _, binding := range in.bindings {
		if binding.Code != "" && binding.Code != event.Code {
			continue
		}
		switch event.Kind {
		case EventKeyDown:
			if binding.Kind == EventKeyDown {
				in.trigger(binding.Action, true, binding.Scale, event)
			}
		case EventKeyUp:
			if binding.Kind == EventKeyDown || binding.Kind == EventKeyUp {
				in.trigger(binding.Action, false, 0, event)
			}
		case EventGamepad:
			if binding.Kind == EventGamepad {
				in.value(binding.Action, event.Value*binding.Scale, event)
			}
		case EventPointerDown:
			if binding.Kind == EventPointerDown {
				in.trigger(binding.Action, true, binding.Scale, event)
			}
		case EventPointerUp:
			if binding.Kind == EventPointerDown || binding.Kind == EventPointerUp {
				in.trigger(binding.Action, false, 0, event)
			}
		}
	}
}

// contribKey identifies one physical source. A struct key keeps Apply
// allocation-free in steady state, unlike a concatenated string key.
type contribKey struct {
	group, player, device, code string
}

func contributionKey(event InputEvent) contribKey {
	// Down and up spellings of one physical source share a contribution, so
	// the kind is grouped before it joins the key.
	group := string(event.Kind)
	switch event.Kind {
	case EventKeyDown, EventKeyUp:
		group = "key"
	case EventPointerDown, EventPointerUp:
		group = "pointer"
	case EventActionDown, EventActionUp, EventActionValue:
		group = "action"
	}
	return contribKey{group: group, player: event.PlayerID, device: event.DeviceID, code: event.Code}
}

// applyContribution records one physical source's state for action and derives
// the action's visible state from every active contribution. It returns after
// storing the combined state; Pressed/Released edges fire only on the combined
// down transition.
func (in *Input) applyContribution(action string, active bool, value float64, event InputEvent) {
	action = normalizeAction(action)
	if action == "" {
		return
	}
	if in.contribs == nil {
		in.contribs = map[string]map[contribKey]contribution{}
	}
	perAction := in.contribs[action]
	if perAction == nil {
		perAction = map[contribKey]contribution{}
		in.contribs[action] = perAction
	}
	key := contributionKey(event)
	if active {
		perAction[key] = contribution{value: value, source: event.Code, x: event.X, y: event.Y, seq: in.sequence}
	} else {
		delete(perAction, key)
	}
	state := in.actions[action]
	wasDown := state.Down
	if len(perAction) == 0 {
		if wasDown {
			state.Released = true
			in.setFixedEdge(action, false, true)
		}
		state.Down = false
		state.Value = 0
		state.X = event.X
		state.Y = event.Y
		state.Source = event.Code
		state.Sequence = in.sequence
		in.actions[action] = state
		return
	}
	// The contribution this event just set is the primary source (last event
	// wins, as before); when it was just removed, the newest remaining one is.
	primary, ok := perAction[key]
	if !active || !ok {
		// Pick the remaining contribution with the highest sequence.
		var bestSeq uint64
		first := true
		for _, c := range perAction {
			if first || c.seq > bestSeq {
				bestSeq, primary, first = c.seq, c, false
			}
		}
	}
	if !wasDown {
		state.Pressed = true
		in.setFixedEdge(action, true, false)
	}
	state.Down = true
	state.Value = primary.value
	state.X = primary.x
	state.Y = primary.y
	state.Source = primary.source
	state.Sequence = in.sequence
	in.actions[action] = state
}

func (in *Input) trigger(action string, down bool, value float64, event InputEvent) {
	in.applyContribution(action, down, value, event)
}

func (in *Input) value(action string, value float64, event InputEvent) {
	in.applyContribution(action, value != 0, value, event)
}

func (in *Input) setFixedEdge(action string, pressed, released bool) {
	if in.fixedEdges == nil {
		in.fixedEdges = make(map[string]fixedEdgeState)
	}
	edge := in.fixedEdges[action]
	if pressed {
		edge.pressed = true
	}
	if released {
		edge.released = true
	}
	in.fixedEdges[action] = edge
}

// BeginFixedStep switches edge queries (Pressed/Released) to the accumulated
// fixed-step latches so 0-step render frames do not drop edges before a fixed step runs.
func (in *Input) BeginFixedStep() {
	if in == nil {
		return
	}
	in.inFixedStep = true
}

// EndFixedStep clears fixed-step edge latches after one fixed tick so multi-step
// catch-up frames do not fire a single edge multiple times.
func (in *Input) EndFixedStep() {
	if in == nil {
		return
	}
	in.inFixedStep = false
	clear(in.fixedEdges)
}

// EndFrame clears edge-triggered flags and raw events while preserving held
// action state. Fixed-step edge latches survive 0-step frames until EndFixedStep.
func (in *Input) EndFrame() {
	if in == nil {
		return
	}
	for action, state := range in.actions {
		state.Pressed = false
		state.Released = false
		if !state.Down {
			state.Value = 0
		}
		in.actions[action] = state
	}
	// Keep the buffer: Events returns a copy, so nothing outside holds it.
	clear(in.events)
	in.events = in.events[:0]
	in.pointerDX = 0
	in.pointerDY = 0
}

// Action returns the current state for action.
func (in *Input) Action(action string) ActionState {
	if in == nil {
		return ActionState{}
	}
	key := normalizeAction(action)
	state := in.actions[key]
	if in.inFixedStep {
		edge := in.fixedEdges[key]
		state.Pressed = edge.pressed
		state.Released = edge.released
	}
	return state
}

// Down reports whether action is currently held.
func (in *Input) Down(action string) bool {
	return in.Action(action).Down
}

// Pressed reports whether action transitioned down this frame.
func (in *Input) Pressed(action string) bool {
	return in.Action(action).Pressed
}

// Released reports whether action transitioned up this frame.
func (in *Input) Released(action string) bool {
	return in.Action(action).Released
}

// Pointer returns the latest pointer coordinates in surface-local pixels.
func (in *Input) Pointer() (x, y float64) {
	if in == nil {
		return 0, 0
	}
	return in.pointerX, in.pointerY
}

// PointerDelta returns the accumulated mouse/pointer movement delta (dx, dy)
// for the current frame, including pointer-lock movement deltas, and resets
// to zero on EndFrame.
func (in *Input) PointerDelta() (dx, dy float64) {
	if in == nil {
		return 0, 0
	}
	return in.pointerDX, in.pointerDY
}

// PointerLocked reports whether pointer-lock mode is active.
func (in *Input) PointerLocked() bool {
	return in != nil && in.pointerLocked
}

// SetPointerLocked sets pointer-lock mode and resets position delta anchoring.
func (in *Input) SetPointerLocked(locked bool) {
	if in == nil {
		return
	}
	in.pointerLocked = locked
	in.hasPointerPos = false
}

// Events returns the raw events delivered in the current frame.
func (in *Input) Events() []InputEvent {
	if in == nil || len(in.events) == 0 {
		return nil
	}
	out := make([]InputEvent, len(in.events))
	copy(out, in.events)
	return out
}

// normalize returns normalizeCode(s), from the cache when s needs a change.
func (in *Input) normalize(s string) string {
	if cached, ok := in.normalized[s]; ok {
		return cached
	}
	n := normalizeCode(s)
	if n == s || len(n) == 0 {
		// Already normalized: strings.ToLower returned s without copying.
		return n
	}
	if in.normalized == nil {
		in.normalized = make(map[string]string)
	}
	if len(in.normalized) < maxNormalized {
		in.normalized[s] = n
	}
	return n
}

func normalizeAction(action string) string {
	return strings.ToLower(strings.TrimSpace(action))
}

func normalizeCode(code string) string {
	return strings.ToLower(strings.TrimSpace(code))
}
