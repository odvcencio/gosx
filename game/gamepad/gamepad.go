package gamepad

import (
	"fmt"
	"math"

	"m31labs.dev/gosx/game"
	"m31labs.dev/gosx/game/host"
)

// changeEpsilon is the minimum value delta that counts as a change worth
// reporting. Real hardware reports tiny jitter even at rest; without a
// threshold Poll would call Input.Apply for every axis on every poll.
const changeEpsilon = 1e-3

// Source supplies typed browser gamepad snapshots.
type Source = host.GamepadSource

// State is one gamepad snapshot.
type State = host.GamepadState

// Config controls how Poller translates gamepad state into game.InputEvent
// calls.
type Config struct {
	// Deadzone is the radial deadzone applied to each stick (an axis pair),
	// in [0,1). Zero selects 0.15.
	Deadzone float64
	// PlayerID is stamped on every emitted InputEvent. Leave it empty for
	// the common single-local-player case, where the server assigns player
	// identity from the connection rather than the input payload.
	PlayerID string
	// AllowNonStandard includes gamepads whose Mapping is not "standard".
	// Button and axis indices are not portable across hardware for such a
	// pad, so this defaults to false (excluded).
	AllowNonStandard bool
}

func (c Config) normalized() Config {
	if c.Deadzone <= 0 {
		c.Deadzone = 0.15
	}
	if c.Deadzone >= 1 {
		c.Deadzone = 0.99
	}
	return c
}

// Poller tracks per-gamepad edge state across polls so Poll only reports
// values that changed. The zero value is not usable; construct one with
// NewPoller.
type Poller struct {
	cfg         Config
	connectedID map[int]string
	buttons     map[int][]float64
	axes        map[int][]float64
	seen        map[int]bool
	scratch     []float64
}

// NewPoller creates a Poller with cfg. cfg's zero value is a single local
// player, a 0.15 deadzone, and standard-mapping-only pads.
func NewPoller(cfg Config) *Poller {
	return &Poller{
		cfg:         cfg.normalized(),
		connectedID: make(map[int]string),
		buttons:     make(map[int][]float64),
		axes:        make(map[int][]float64),
		seen:        make(map[int]bool),
	}
}

// Poll reads source and applies every changed button and axis value to
// input as a game.EventGamepad InputEvent with code "buttonN" or "axisN".
func (p *Poller) Poll(source Source, input *game.Input) {
	if p == nil || source == nil || input == nil {
		return
	}
	if p.seen == nil {
		p.seen = make(map[int]bool)
	}
	seen := p.seen
	clear(seen)
	for _, pad := range source.Gamepads() {
		if !p.cfg.AllowNonStandard && pad.Mapping != "standard" {
			continue
		}
		seen[pad.Index] = true
		if p.connectedID[pad.Index] != pad.ID {
			// A different physical pad took this slot (or it just connected).
			// Release the old pad's held values under its own device ID so
			// they do not stay down forever, then drop its edge state so the
			// new pad's resting state is not compared against garbage.
			if oldID, had := p.connectedID[pad.Index]; had {
				p.releasePad(pad.Index, oldID, input)
			}
			delete(p.buttons, pad.Index)
			delete(p.axes, pad.Index)
			p.connectedID[pad.Index] = pad.ID
		}
		p.pollButtons(pad, input)
		p.pollAxes(pad, input)
	}
	for index := range p.connectedID {
		if seen[index] {
			continue
		}
		p.releasePad(index, p.connectedID[index], input)
		delete(p.connectedID, index)
	}
}

func (p *Poller) releasePad(index int, deviceID string, input *game.Input) {
	for i, prev := range p.buttons[index] {
		p.releaseValue(prev, buttonCode(i), deviceID, input)
	}
	for i, prev := range p.axes[index] {
		p.releaseValue(prev, axisCode(i), deviceID, input)
	}
	delete(p.buttons, index)
	delete(p.axes, index)
}

func (p *Poller) releaseValue(value float64, code, deviceID string, input *game.Input) {
	if value == 0 {
		return
	}
	input.Apply(game.InputEvent{
		Kind:     game.EventGamepad,
		Code:     code,
		Value:    0,
		PlayerID: p.cfg.PlayerID,
		DeviceID: deviceID,
	})
}

func valueChanged(value, old float64) bool {
	if math.Abs(value-old) >= changeEpsilon {
		return true
	}
	return (value == 0 || value == 1 || value == -1) && old != value
}

func (p *Poller) pollButtons(pad State, input *game.Input) {
	prev := p.buttons[pad.Index]
	if len(prev) > len(pad.Buttons) {
		for i := len(pad.Buttons); i < len(prev); i++ {
			p.releaseValue(prev[i], buttonCode(i), pad.ID, input)
		}
	}
	if len(prev) < len(pad.Buttons) {
		next := make([]float64, len(pad.Buttons))
		copy(next, prev)
		prev = next
	}
	prev = prev[:len(pad.Buttons)]
	for i, value := range pad.Buttons {
		old := prev[i]
		if !valueChanged(value, old) {
			continue
		}
		prev[i] = value
		input.Apply(game.InputEvent{
			Kind:     game.EventGamepad,
			Code:     buttonCode(i),
			Value:    value,
			PlayerID: p.cfg.PlayerID,
			DeviceID: pad.ID,
		})
	}
	p.buttons[pad.Index] = prev
}

func (p *Poller) pollAxes(pad State, input *game.Input) {
	adjusted := p.scratch
	if cap(adjusted) < len(pad.Axes) {
		adjusted = make([]float64, len(pad.Axes))
	}
	adjusted = adjusted[:len(pad.Axes)]
	copy(adjusted, pad.Axes)
	for i := 0; i+1 < len(adjusted); i += 2 {
		adjusted[i], adjusted[i+1] = applyRadialDeadzone(adjusted[i], adjusted[i+1], p.cfg.Deadzone)
	}
	if len(adjusted)%2 == 1 {
		last := len(adjusted) - 1
		adjusted[last] = applyLinearDeadzone(adjusted[last], p.cfg.Deadzone)
	}

	prev := p.axes[pad.Index]
	if len(prev) > len(adjusted) {
		for i := len(adjusted); i < len(prev); i++ {
			p.releaseValue(prev[i], axisCode(i), pad.ID, input)
		}
	}
	if len(prev) < len(adjusted) {
		next := make([]float64, len(adjusted))
		copy(next, prev)
		prev = next
	}
	prev = prev[:len(adjusted)]
	for i, value := range adjusted {
		old := prev[i]
		if !valueChanged(value, old) {
			continue
		}
		prev[i] = value
		input.Apply(game.InputEvent{
			Kind:     game.EventGamepad,
			Code:     axisCode(i),
			Value:    value,
			PlayerID: p.cfg.PlayerID,
			DeviceID: pad.ID,
		})
	}
	p.axes[pad.Index] = prev
	p.scratch = adjusted[:0]
}

// codeCache holds the "buttonN" and "axisN" codes for the indices a standard
// pad uses, so Poll does not format a string for every changed value.
const codeCache = 32

var (
	buttonCodes [codeCache]string
	axisCodes   [codeCache]string
)

func init() {
	for i := range codeCache {
		buttonCodes[i] = fmt.Sprintf("button%d", i)
		axisCodes[i] = fmt.Sprintf("axis%d", i)
	}
}

func buttonCode(i int) string {
	if i >= 0 && i < codeCache {
		return buttonCodes[i]
	}
	return fmt.Sprintf("button%d", i)
}

func axisCode(i int) string {
	if i >= 0 && i < codeCache {
		return axisCodes[i]
	}
	return fmt.Sprintf("axis%d", i)
}

// applyRadialDeadzone rescales a stick's (x,y) pair so the dead zone reads as
// exactly 0 and the response ramps smoothly from there to full deflection at
// the edge, instead of snapping straight from 0 to deadzone.
func applyRadialDeadzone(x, y, deadzone float64) (float64, float64) {
	magnitude := math.Hypot(x, y)
	if magnitude < deadzone {
		return 0, 0
	}
	clamped := magnitude
	if clamped > 1 {
		clamped = 1
	}
	scale := (clamped - deadzone) / (1 - deadzone) / magnitude
	return x * scale, y * scale
}

// applyLinearDeadzone is applyRadialDeadzone for a lone, unpaired axis (a
// trigger reported on the axes array rather than the buttons array, on some
// non-conforming hardware).
func applyLinearDeadzone(v, deadzone float64) float64 {
	sign := 1.0
	if v < 0 {
		sign = -1
		v = -v
	}
	if v < deadzone {
		return 0
	}
	if v > 1 {
		v = 1
	}
	return sign * (v - deadzone) / (1 - deadzone)
}
