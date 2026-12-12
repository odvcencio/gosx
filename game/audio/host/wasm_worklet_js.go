//go:build js && wasm

package audiohost

import (
	"errors"
	"fmt"
	"syscall/js"

	"m31labs.dev/gosx/client/jsutil"
	"m31labs.dev/gosx/game/audio/worklet"
)

// WASMWorkletOptions supplies a compiled reactor and an optional opaque image.
// Validate the image with the backend before calling NewWASMWorklet. Module is
// shared across nodes; each node owns a separate reactor instance and buffers.
//
// InputChannels is the channel count of the node's single input. Zero keeps
// the historical layout: no inputs, and the output channel count as the node
// channel count. A positive value (1 or 2) creates exactly one explicit,
// discrete input with that many channels, independent of the output count:
// a mono input can feed a stereo node without changing its output layout.
type WASMWorkletOptions struct {
	Module        js.Value
	Image         []byte
	Backend       worklet.Backend
	Info          worklet.ImageInfo
	ID            string
	LatencyMS     float64
	InputChannels int
}

// CompileWASM compiles a reactor once for reuse by multiple worklet nodes.
// Call it from a goroutine. Closing the host cancels an outstanding compile.
func (h *HostJS) CompileWASM(raw []byte) (module js.Value, err error) {
	defer recoverAudio("compile WASM audio reactor", &err)
	if h.closed {
		return js.Undefined(), ErrClosed
	}
	wasm := js.Global().Get("WebAssembly")
	if !wasm.Truthy() || wasm.Get("compile").Type() != js.TypeFunction {
		return js.Undefined(), ErrUnsupported
	}
	return h.await(wasm.Call("compile", jsutil.NewUint8ArrayFromBytes(raw)))
}

// NewWASMWorklet creates a node using GoSX's external processor asset. First
// load worklet.Path() through AddWorkletModule. The existing WorkletNodeJS API
// owns ports and errors; the processor's close message also stops rendering.
func (h *HostJS) NewWASMWorklet(o WASMWorkletOptions) (node *WorkletNodeJS, err error) {
	defer recoverAudio("create WASM audio worklet", &err)
	if h.closed {
		return nil, ErrClosed
	}
	backend, err := o.Backend.Options()
	if err != nil {
		return nil, err
	}
	if err := o.Backend.ValidateImage(o.Info); err != nil {
		return nil, err
	}
	if !nonnegative(o.LatencyMS) || o.Module.Type() != js.TypeObject || !o.Module.InstanceOf(js.Global().Get("WebAssembly").Get("Module")) {
		return nil, errors.New("audio: invalid WASM worklet options")
	}
	if o.InputChannels < 0 || o.InputChannels > 2 {
		return nil, errors.New("audio: WASM worklet input channels must be 0, 1 or 2")
	}
	var image any
	if len(o.Image) != 0 {
		image = jsutil.NewUint8ArrayFromBytes(o.Image).Get("buffer")
	}
	numberOfInputs := 0
	channelCount := o.Backend.Channels
	if o.InputChannels > 0 {
		numberOfInputs = 1
		channelCount = o.InputChannels
	}
	node, err = h.NewWorklet(worklet.ProcessorName, WorkletOptions{
		NumberOfInputs:  numberOfInputs,
		NumberOfOutputs: 1, ChannelCount: channelCount,
		ChannelCountMode: "explicit", ChannelInterpretation: "discrete",
		OutputChannelCount: []int{o.Backend.Channels},
		ProcessorOptions: map[string]any{
			"m": o.Module, "i": image, "r": o.ID, "l": o.LatencyMS, "backend": backend,
			"info": o.Info.Options(),
		},
	})
	if err == nil {
		node.wasmProcessor = true
		node.inputChannels = o.InputChannels
	}
	return node, err
}

// PutSample hands one decoded recording to the sample pool of the audio
// context this node belongs to. Every node of the context shares the pool, so
// a recording that two scores read is sent once. decoded is the buffer
// DecodeAudioData returned. Its length, rate and channel count must be those
// the image declared in need; a decoder that rounded them differently is an
// error, and the caller falls back to something it can still play. The
// processor answers with a MsgStored event naming need's key. The call copies
// the samples; it does not keep decoded.
func (n *WorkletNodeJS) PutSample(need worklet.SampleNeed, decoded Buffer) (err error) {
	defer recoverAudio("put sample", &err)
	if err := need.Validate(); err != nil {
		return err
	}
	buffer, ok := decoded.(js.Value)
	if !ok || buffer.Type() != js.TypeObject {
		return errors.New("audio: sample is not a decoded buffer")
	}
	channels := 1
	if need.Stereo {
		channels = 2
	}
	if buffer.Get("length").Int() != need.Frames || int(buffer.Get("sampleRate").Float()) != need.Rate ||
		buffer.Get("numberOfChannels").Int() < channels {
		return fmt.Errorf("audio: sample %s decoded as %d frames at %.0f Hz in %d channels, not %d frames at %d Hz in %d",
			worklet.SampleKey(need.ID), buffer.Get("length").Int(), buffer.Get("sampleRate").Float(),
			buffer.Get("numberOfChannels").Int(), need.Frames, need.Rate, channels)
	}
	pcm := js.Global().Get("Float32Array").New(need.Frames * channels)
	for c := 0; c < channels; c++ {
		pcm.Call("set", buffer.Call("getChannelData", c), c*need.Frames)
	}
	return n.PostMessage(map[string]any{
		"t": "s", "id": worklet.SampleKey(need.ID), "rate": need.Rate, "frames": need.Frames,
		"stereo": need.Stereo, "pcm": pcm.Get("buffer"),
	}, pcm.Get("buffer"))
}

// QuerySamples asks which of keys the pool holds (all of its keys when none
// are given). The answer is a MsgHave event carrying request.
func (n *WorkletNodeJS) QuerySamples(request string, keys ...string) error {
	ids := make([]any, len(keys))
	for i, k := range keys {
		ids[i] = k
	}
	message := map[string]any{"t": "h", "r": request}
	if len(keys) != 0 {
		message["ids"] = ids
	}
	return n.PostMessage(message)
}

// DropSamples removes recordings from the pool. Reactors that already copied
// them keep their own copies.
func (n *WorkletNodeJS) DropSamples(keys ...string) error {
	ids := make([]any, len(keys))
	for i, k := range keys {
		ids[i] = k
	}
	return n.PostMessage(map[string]any{"t": "d", "ids": ids})
}

// NewSamplePool creates a node that holds no reactor. Its port reaches the
// sample pool of the audio context (PutSample, QuerySamples, DropSamples), so a
// page can fill the pool before the first score starts. Load worklet.Path()
// through AddWorkletModule first. The node is never connected to an output.
func (h *HostJS) NewSamplePool(backend worklet.Backend) (node *WorkletNodeJS, err error) {
	defer recoverAudio("create sample pool", &err)
	if h.closed {
		return nil, ErrClosed
	}
	options, err := backend.Options()
	if err != nil {
		return nil, err
	}
	node, err = h.NewWorklet(worklet.ProcessorName, WorkletOptions{
		NumberOfInputs: 0, NumberOfOutputs: 1, ChannelCount: backend.Channels,
		ChannelCountMode: "explicit", ChannelInterpretation: "discrete",
		OutputChannelCount: []int{backend.Channels},
		ProcessorOptions:   map[string]any{"pool": true, "backend": options, "r": "pool", "info": map[string]any{"requiredCapabilities": 0}},
	})
	if err == nil {
		node.wasmProcessor = true
	}
	return node, err
}
