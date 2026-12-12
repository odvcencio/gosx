//go:build js && wasm

package audiohost

import (
	"context"
	"errors"
	"fmt"
	"syscall/js"

	"m31labs.dev/gosx/client/jsutil"
)

// HostJS is the real browser Host, backed by a WebAudio AudioContext.
type HostJS struct {
	ctx                      js.Value
	mixer                    js.Value // window.__gosx.audioMixer when shared
	shared                   bool
	closed                   bool
	lifetime                 context.Context
	cancel                   context.CancelFunc
	worklets                 map[*WorkletNodeJS]struct{}
	sources                  map[*sourceNodeJS]struct{}
	inputs                   map[*InputJS]struct{}
	inputHandlers            []func()
	deviceChange             js.Func
	hasDeviceChange          bool
	deviceListenerRegistered bool
}

// NewHostJS creates an AudioContext-backed Host. It fails if neither
// AudioContext nor the legacy webkitAudioContext constructor is available.
// The context starts suspended, per browser autoplay policy — call
// Player.Unlock from a user gesture handler to start it running.
func NewHostJS() (*HostJS, error) {
	return NewHostJSWithOptions(HostOptions{})
}

// NewHostJSWithOptions creates a context with the requested device settings.
// Unsupported rates and browser construction errors are returned to the caller.
func NewHostJSWithOptions(options HostOptions) (host *HostJS, err error) {
	defer recoverAudio("create context", &err)
	if !nonnegative(options.SampleRate) {
		return nil, errors.New("audio: invalid sample rate")
	}
	if !options.Private {
		mixer, ctx, err := adoptSharedContext(options)
		if err != nil {
			return nil, err
		}
		if !mixer.IsUndefined() {
			lifetime, cancel := context.WithCancel(context.Background())
			return &HostJS{ctx: ctx, mixer: mixer, shared: true, lifetime: lifetime, cancel: cancel, worklets: make(map[*WorkletNodeJS]struct{}), sources: make(map[*sourceNodeJS]struct{}), inputs: make(map[*InputJS]struct{})}, nil
		}
	}
	ctor := js.Global().Get("AudioContext")
	if ctor.Type() != js.TypeFunction {
		ctor = js.Global().Get("webkitAudioContext")
	}
	if ctor.Type() != js.TypeFunction {
		return nil, errors.New("audio: AudioContext is not available")
	}
	settings := map[string]any{}
	if options.SampleRate > 0 {
		settings["sampleRate"] = options.SampleRate
	}
	if options.LatencyHint != "" {
		settings["latencyHint"] = options.LatencyHint
	}
	audioContext := ctor.New(settings)
	lifetime, cancel := context.WithCancel(context.Background())
	return &HostJS{ctx: audioContext, lifetime: lifetime, cancel: cancel, worklets: make(map[*WorkletNodeJS]struct{}), sources: make(map[*sourceNodeJS]struct{}), inputs: make(map[*InputJS]struct{})}, nil
}

func (h *HostJS) CurrentTime() float64 { return h.ctx.Get("currentTime").Float() }
func (h *HostJS) State() string        { return h.ctx.Get("state").String() }

func (h *HostJS) Resume() (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("audio: resume: %v", r)
		}
	}()
	if h.closed {
		return ErrClosed
	}
	h.ctx.Call("resume")
	return nil
}

func (h *HostJS) CreateGain() GainNode {
	return &gainNodeJS{value: h.ctx.Call("createGain"), host: h}
}

func (h *HostJS) CreateCompressor() CompressorNode {
	return &compressorNodeJS{value: h.ctx.Call("createDynamicsCompressor")}
}

func (h *HostJS) CreateBiquadFilter() BiquadFilterNode {
	return &biquadFilterNodeJS{value: h.ctx.Call("createBiquadFilter"), host: h}
}

func (h *HostJS) CreateConvolver() ConvolverNode {
	return &convolverNodeJS{value: h.ctx.Call("createConvolver"), host: h}
}

func (h *HostJS) CreateImpulseBuffer(duration, decay float64) (buf Buffer, err error) {
	defer recoverAudio("create impulse buffer", &err)
	if h.closed {
		return nil, ErrClosed
	}
	if duration <= 0 {
		duration = 1.8
	}
	if decay <= 0 {
		decay = 2.5
	}
	rate := h.SampleRate()
	if rate <= 0 {
		rate = 44100
	}
	channels, err := GenerateImpulseResponse(2, int(rate), duration, decay)
	if err != nil {
		return nil, err
	}
	length := len(channels[0])
	audioBuf := h.ctx.Call("createBuffer", len(channels), length, rate)
	for ch, samples := range channels {
		dst := audioBuf.Call("getChannelData", ch)
		for i, v := range samples {
			dst.SetIndex(i, v)
		}
	}
	return audioBuf, nil
}

func (h *HostJS) CreateSource(buffer Buffer) SourceNode {
	node := h.ctx.Call("createBufferSource")
	if jsBuffer, ok := buffer.(js.Value); ok {
		node.Set("buffer", jsBuffer)
	}
	source := &sourceNodeJS{value: node, host: h}
	h.sources[source] = struct{}{}
	return source
}

func (h *HostJS) Destination() Node {
	if h.shared {
		if input := h.mixer.Call("input", "master"); input.Type() == js.TypeObject {
			return &busInputJS{value: input}
		}
	}
	return &rawNodeJS{value: h.ctx.Get("destination")}
}

func (h *HostJS) DecodeAudioData(data []byte) (buffer Buffer, err error) {
	defer recoverAudio("decode", &err)
	if h.closed {
		return nil, ErrClosed
	}
	array := jsutil.NewUint8ArrayFromBytes(data)
	value, err := h.await(h.ctx.Call("decodeAudioData", array.Get("buffer")))
	if err != nil {
		return nil, err
	}
	if h.closed {
		return nil, ErrClosed
	}
	return value, nil
}

func jsValueOf(n Node) js.Value {
	switch v := n.(type) {
	case *rawNodeJS:
		return v.value
	case *busInputJS:
		return v.value
	case *pannerNodeJS3D:
		return v.value
	case *gainNodeJS:
		return v.value
	case *compressorNodeJS:
		return v.value
	case *sourceNodeJS:
		return v.value
	case *WorkletNodeJS:
		return v.value
	case *InputJS:
		return v.source
	case *oscillatorNodeJS:
		return v.value
	case *pannerNodeJS:
		return v.value
	case *delayNodeJS:
		return v.value
	case *biquadFilterNodeJS:
		return v.value
	case *convolverNodeJS:
		return v.value
	default:
		return js.Undefined()
	}
}

type rawNodeJS struct{ value js.Value }

func (n *rawNodeJS) Connect(dst Node) { n.value.Call("connect", jsValueOf(dst)) }
func (n *rawNodeJS) Disconnect()      { n.value.Call("disconnect") }

type gainNodeJS struct {
	value js.Value
	host  *HostJS
}

func (n *gainNodeJS) Connect(dst Node)      { n.value.Call("connect", jsValueOf(dst)) }
func (n *gainNodeJS) Disconnect()           { n.value.Call("disconnect") }
func (n *gainNodeJS) SetGain(value float64) { n.value.Get("gain").Set("value", value) }

type compressorNodeJS struct{ value js.Value }

func (n *compressorNodeJS) Connect(dst Node) { n.value.Call("connect", jsValueOf(dst)) }
func (n *compressorNodeJS) Disconnect()      { n.value.Call("disconnect") }
func (n *compressorNodeJS) Configure(threshold, ratio, attack, release float64) {
	n.value.Get("threshold").Set("value", threshold)
	n.value.Get("ratio").Set("value", ratio)
	n.value.Get("attack").Set("value", attack)
	n.value.Get("release").Set("value", release)
}

type sourceNodeJS struct {
	value    js.Value
	host     *HostJS
	ended    js.Func
	hasEnded bool
}

func (n *sourceNodeJS) Connect(dst Node) { n.value.Call("connect", jsValueOf(dst)) }
func (n *sourceNodeJS) Disconnect() {
	n.clearEnded()
	delete(n.host.sources, n)
	n.value.Call("disconnect")
}
func (n *sourceNodeJS) SetLoop(loop bool)            { n.value.Set("loop", loop) }
func (n *sourceNodeJS) SetPlaybackRate(rate float64) { n.value.Get("playbackRate").Set("value", rate) }
func (n *sourceNodeJS) Start(at float64)             { n.value.Call("start", at) }
func (n *sourceNodeJS) Stop(at float64)              { n.value.Call("stop", at) }
func (n *sourceNodeJS) OnEnded(fn func()) {
	n.clearEnded()
	if fn == nil || n.host.closed {
		return
	}
	n.ended = js.FuncOf(func(js.Value, []js.Value) any {
		n.clearEnded()
		delete(n.host.sources, n)
		fn()
		return nil
	})
	n.hasEnded = true
	n.value.Set("onended", n.ended)
}

func (n *sourceNodeJS) clearEnded() {
	n.value.Set("onended", js.Null())
	if n.hasEnded {
		n.ended.Release()
		n.hasEnded = false
	}
}

type biquadFilterNodeJS struct {
	value js.Value
	host  *HostJS
}

func (n *biquadFilterNodeJS) Connect(dst Node) { n.value.Call("connect", jsValueOf(dst)) }
func (n *biquadFilterNodeJS) Disconnect()      { n.value.Call("disconnect") }

func (n *biquadFilterNodeJS) SetType(t FilterType) (err error) {
	defer recoverAudio("biquad type", &err)
	if n.host.closed {
		return ErrClosed
	}
	switch t {
	case FilterLowpass, FilterHighpass, FilterBandpass, FilterPeaking:
		n.value.Set("type", string(t))
		return nil
	default:
		return errors.New("audio: invalid biquad filter type")
	}
}

func (n *biquadFilterNodeJS) SetFrequency(hz float64) (err error) {
	defer recoverAudio("biquad frequency", &err)
	if n.host.closed {
		return ErrClosed
	}
	if !nonnegative(hz) || hz == 0 {
		return errors.New("audio: invalid biquad filter frequency")
	}
	n.value.Get("frequency").Set("value", hz)
	return nil
}

func (n *biquadFilterNodeJS) SetQ(q float64) (err error) {
	defer recoverAudio("biquad Q", &err)
	if n.host.closed {
		return ErrClosed
	}
	if !nonnegative(q) {
		return errors.New("audio: invalid biquad filter Q")
	}
	n.value.Get("Q").Set("value", q)
	return nil
}

func (n *biquadFilterNodeJS) SetGain(db float64) (err error) {
	defer recoverAudio("biquad gain", &err)
	if n.host.closed {
		return ErrClosed
	}
	if !finite(db) {
		return errors.New("audio: invalid biquad filter gain")
	}
	n.value.Get("gain").Set("value", db)
	return nil
}

func (n *biquadFilterNodeJS) Configure(cfg BiquadFilterConfig) error {
	if err := ValidateFilterConfig(cfg); err != nil {
		return err
	}
	if err := n.SetType(cfg.Type); err != nil {
		return err
	}
	if err := n.SetFrequency(cfg.Frequency); err != nil {
		return err
	}
	if cfg.Q > 0 {
		if err := n.SetQ(cfg.Q); err != nil {
			return err
		}
	}
	return n.SetGain(cfg.Gain)
}

type convolverNodeJS struct {
	value js.Value
	host  *HostJS
}

func (n *convolverNodeJS) Connect(dst Node) { n.value.Call("connect", jsValueOf(dst)) }
func (n *convolverNodeJS) Disconnect()      { n.value.Call("disconnect") }
func (n *convolverNodeJS) SetNormalize(normalize bool) {
	n.value.Set("normalize", normalize)
}
func (n *convolverNodeJS) SetBuffer(buffer Buffer) (err error) {
	defer recoverAudio("convolver buffer", &err)
	if n.host.closed {
		return ErrClosed
	}
	if jsBuf, ok := buffer.(js.Value); ok {
		n.value.Set("buffer", jsBuf)
		return nil
	}
	return errors.New("audio: invalid convolver impulse buffer")
}
