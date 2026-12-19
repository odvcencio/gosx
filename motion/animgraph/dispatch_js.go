//go:build js && wasm

package animgraph

import (
	"encoding/binary"
	"errors"
	"math"
	"sync"
	"syscall/js"
)

type rigKey struct {
	target string
	hash   uint32
}

type dispatcher struct {
	encoder FrameEncoder
	defined map[rigKey]bool
	buf     js.Value
	bufCap  int
	view    js.Value
	viewLen int
	fb      js.Value // Float64Array the runtime fills with the frame's feedback
	fbBytes js.Value
	fbGo    []byte
	vals    []float64
}

var (
	dispatchMu sync.Mutex
	dispatch   dispatcher
)

const feedbackFloats = 3 + 9*MaxIK + 6*MaxLookAt + 4

// Dispatch sends the instances' current poses to the mounted Scene3D engine
// named target (its engine ID or mount element ID), then reads each model's
// Feedback. Call it once per frame after Step. The first call per Program
// sends its rig description. It returns ErrNotReady while the runtime loads.
func Dispatch(target string, models ...*Instance) error {
	dispatchMu.Lock()
	defer dispatchMu.Unlock()
	d := &dispatch
	root := js.Global().Get("__gosx")
	if root.IsUndefined() || root.IsNull() {
		return ErrNotReady
	}
	api := root.Get("scene3d")
	if api.IsUndefined() || api.IsNull() || api.Get("dispatchAnimationFrame").Type() != js.TypeFunction {
		return ErrNotReady
	}
	if d.defined == nil {
		d.defined = map[rigKey]bool{}
	}
	for _, in := range models {
		if in == nil {
			continue
		}
		key := rigKey{target: target, hash: in.prog.rigHash}
		if d.defined[key] {
			continue
		}
		api.Call("defineAnimationRig", in.prog.rigHash, string(in.prog.rigJSON))
		d.defined[key] = true
	}
	data, err := d.encoder.Encode(models...)
	if err != nil {
		return err
	}
	if d.bufCap < len(data) {
		d.bufCap = 2 * len(data)
		d.buf = js.Global().Get("Uint8Array").New(d.bufCap)
		d.viewLen = -1
	}
	// Frames usually keep their size, so the exact-length view is reused.
	if d.viewLen != len(data) {
		d.view = d.buf.Call("subarray", 0, len(data))
		d.viewLen = len(data)
	}
	view := d.view
	js.CopyBytesToJS(view, data)
	// The runtime writes every model's feedback into fb, so one call carries
	// the frame and brings the feedback back.
	d.ensureFeedback(batchHeader + len(models)*(1+feedbackFloats))
	result := api.Call("dispatchAnimationFrame", target, view, d.fb, true)
	js.CopyBytesToGo(d.fbGo, d.fbBytes)
	d.decodeFloats(len(d.fbGo) / 8)
	batched := d.vals[3] == 1 && result.Type() == js.TypeObject
	if !batched || d.vals[0] != 0 {
		// An older runtime ignores fb, or the frame was not applied.
		if result.Type() == js.TypeObject && !result.Get("applied").Truthy() {
			reason := result.Get("reason")
			if reason.Type() == js.TypeString && reason.String() != "not-ready" {
				return errors.New("animgraph: frame rejected: " + reason.String())
			}
			return ErrNotReady
		}
		if !batched {
			return d.readFeedbackEach(api, target, models)
		}
	}
	if int(d.vals[1]) > len(d.vals) {
		// fb was too small for this frame: have the runtime write the same
		// records into a larger one.
		d.ensureFeedback(int(d.vals[1]))
		if api.Call("animationFeedbackBatch", target, d.fb, true).Int() <= 0 {
			return nil
		}
		js.CopyBytesToGo(d.fbGo, d.fbBytes)
		d.decodeFloats(len(d.fbGo) / 8)
	}
	d.applyFeedback(target, models)
	return nil
}

// batchHeader is the number of leading floats in a batched feedback buffer;
// see animationFeedbackBatch in the runtime.
const batchHeader = 4

// ensureFeedback makes fb (and its Go mirrors) hold at least floats values.
func (d *dispatcher) ensureFeedback(floats int) {
	if len(d.fbGo) >= floats*8 && !d.fb.IsUndefined() && !d.fb.IsNull() {
		return
	}
	if floats < feedbackFloats {
		floats = feedbackFloats
	}
	floats = floats + floats/2
	d.fb = js.Global().Get("Float64Array").New(floats)
	d.fbBytes = js.Global().Get("Uint8Array").New(d.fb.Get("buffer"))
	d.fbGo = make([]byte, floats*8)
	d.vals = make([]float64, floats)
}

func (d *dispatcher) decodeFloats(n int) {
	for i := 0; i < n; i++ {
		d.vals[i] = math.Float64frombits(binary.LittleEndian.Uint64(d.fbGo[i*8:]))
	}
}

// applyFeedback hands each model its record from a batched buffer. Records
// follow the order of the dispatched models; a count that does not match means
// the buffer does not describe this frame, and no feedback is applied.
func (d *dispatcher) applyFeedback(target string, models []*Instance) {
	count := 0
	for _, in := range models {
		if in != nil {
			count++
		}
	}
	if int(d.vals[2]) != count {
		return
	}
	at := batchHeader
	for _, in := range models {
		if in == nil {
			continue
		}
		if at >= len(d.vals) {
			return
		}
		n := int(d.vals[at])
		at++
		if n <= 0 || n > feedbackFloats+1+3*MaxIK || at+n > len(d.vals) {
			at += max(n, 0)
			continue
		}
		d.deliver(target, in, d.vals[at:at+n])
		at += n
	}
}

// readFeedbackEach is the slow path for a runtime without batching: one
// crossing per model.
func (d *dispatcher) readFeedbackEach(api js.Value, target string, models []*Instance) error {
	one := js.Global().Get("Float64Array").New(feedbackFloats)
	oneBytes := js.Global().Get("Uint8Array").New(one.Get("buffer"))
	buf := make([]byte, feedbackFloats*8)
	vals := make([]float64, feedbackFloats)
	for _, in := range models {
		if in == nil {
			continue
		}
		n := api.Call("animationFeedback", target, in.id, one).Int()
		if n <= 0 || n > feedbackFloats {
			continue
		}
		js.CopyBytesToGo(buf, oneBytes)
		for i := 0; i < n; i++ {
			vals[i] = math.Float64frombits(binary.LittleEndian.Uint64(buf[i*8:]))
		}
		d.deliver(target, in, vals[:n])
	}
	return nil
}

func (d *dispatcher) deliver(target string, in *Instance, vals []float64) {
	in.mu.Lock()
	decoded := in.feedback.DecodeFeedback(vals)
	mismatch := decoded && in.feedback.RigHash != in.prog.rigHash
	in.mu.Unlock()
	if mismatch {
		d.defined[rigKey{target: target, hash: in.prog.rigHash}] = false
	}
}
